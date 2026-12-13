"""Equipment coding standard — ساختمان-واحد-خط-شناسه-شمارنده.

The rules are tested pure; the API is driven over real HTTP and the database
re-read, because the promise is "a malformed tag never reaches the registry".
"""

from __future__ import annotations

from django.core.cache import cache
from django.test import SimpleTestCase, TestCase
from rest_framework.test import APIClient

from apps.maintenance.domain.services.equipmentCodeRules import (
    DEFAULT_DEVICE_TYPES,
    DEFAULT_UNITS,
    EquipmentCodeError,
    buildParts,
    nextCounter,
    parseEquipmentCode,
)
from apps.maintenance.infrastructure.models import DeviceModel, EquipmentCodeSegmentModel
from apps.tenancy.infrastructure.models import TenantWorkspaceModel
from apps.tenancy.infrastructure.services.organizationWorkspace import catalog
from tests.support.phase6Helpers import loginViaApi, platformTenantId, seedPlatform

BASE = "/api/v1/maintenance"


class EquipmentCodeRulesTests(SimpleTestCase):
    def testBuildsTheTagFromItsFiveParts(self) -> None:
        parts = buildParts("1", "vi", "1", "fill", "3")
        self.assertEqual(parts.render(), "1-VI-01-FILL-03")
        self.assertEqual(parts.prefix, "1-VI-01-FILL-")

    def testParsesOnlyWellFormedTags(self) -> None:
        self.assertIsNotNone(parseEquipmentCode("2-sa-12-prss-07"))
        for bad in ("1VI01FILL01", "12-VI-01-FILL-01", "1-VIA-01-FILL-01", "1-VI-1-FILL-01",
                    "1-VI-01-FIL-01", "1-VI-01-FILL-1", "PUMP-01", ""):
            self.assertIsNone(parseEquipmentCode(bad), bad)

    def testRejectsEachMalformedPartWithItsField(self) -> None:
        cases = {
            "building": ("12", "VI", "01", "FILL"),
            "unit": ("1", "V1", "01", "FILL"),
            "line": ("1", "VI", "0", "FILL"),
            "deviceType": ("1", "VI", "01", "FIL"),
        }
        for field, args in cases.items():
            with self.assertRaises(EquipmentCodeError) as caught:
                buildParts(*args)
            self.assertEqual(caught.exception.field, field)

    def testNextCounterFillsTheLowestGap(self) -> None:
        prefix = "1-VI-01-FILL-"
        self.assertEqual(nextCounter([], prefix), 1)
        self.assertEqual(nextCounter(["1-VI-01-FILL-01", "1-VI-01-FILL-03"], prefix), 2)
        self.assertEqual(nextCounter(["1-VI-02-FILL-01", "1-AM-01-FILL-01"], prefix), 1)
        full = [f"{prefix}{n:02d}" for n in range(1, 100)]
        self.assertIsNone(nextCounter(full, prefix))

    def testDefaultSheetMatchesThePlantSheet(self) -> None:
        units = dict(DEFAULT_UNITS)
        self.assertEqual(len(units), 19)
        self.assertEqual(units["SO"], "سافت ژل")
        self.assertEqual(units["SA"], "جامدات")
        self.assertEqual(units["DR"], "قطره خوراکی")
        self.assertEqual(units["WT"], "آب‌سازی")
        types = {code for code, _name, _group in DEFAULT_DEVICE_TYPES}
        self.assertEqual(len(types), len(DEFAULT_DEVICE_TYPES), "codes must be unique")
        self.assertTrue({"HSMX", "SHRI", "SCRC", "CAPP", "LABE"} <= types)
        self.assertTrue(all(len(code) == 4 for code in types))


class EquipmentCodingApiTests(TestCase):
    def setUp(self) -> None:
        cache.clear()
        seedPlatform()
        self.tenantId = platformTenantId()
        TenantWorkspaceModel.objects.update_or_create(
            tenantId=self.tenantId,
            defaults={"title": "Test", "enabledModules": [m["code"] for m in catalog()]},
        )
        self.client = APIClient()
        tokens = loginViaApi(self.client)
        self.auth = {"HTTP_AUTHORIZATION": f"Bearer {tokens['accessToken']}"}

    # -- helpers ------------------------------------------------------------------
    def seed(self) -> None:
        response = self.client.post(f"{BASE}/equipment-coding/seed-defaults", {}, format="json", **self.auth)
        self.assertEqual(response.status_code, 200, response.content)

    def register(self, code: str):  # noqa: ANN201
        return self.client.post(
            f"{BASE}/devices", {"code": code, "name": "دستگاه"}, format="json", **self.auth
        )

    def catalogue(self) -> dict:
        response = self.client.get(f"{BASE}/equipment-coding", **self.auth)
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()["data"]

    # -- catalogue ----------------------------------------------------------------
    def testSeedLoadsTheSheetOnceAndIsIdempotent(self) -> None:
        self.assertFalse(self.catalogue()["enforced"])
        self.seed()
        data = self.catalogue()
        self.assertTrue(data["enforced"])
        self.assertEqual(len(data["units"]), len(DEFAULT_UNITS))
        self.assertEqual(len(data["deviceTypes"]), len(DEFAULT_DEVICE_TYPES))
        again = self.client.post(f"{BASE}/equipment-coding/seed-defaults", {}, format="json", **self.auth)
        self.assertEqual(again.json()["data"]["added"], 0)

    def testAddingADeviceTypeNormalisesAndRejectsDuplicates(self) -> None:
        self.seed()
        created = self.client.post(
            f"{BASE}/equipment-coding/segments",
            {"segment": "deviceType", "code": "pump", "name": "پمپ", "groupName": "تأسیسات"},
            format="json",
            **self.auth,
        )
        self.assertEqual(created.status_code, 201, created.content)
        self.assertEqual(created.json()["data"]["code"], "PUMP")
        duplicate = self.client.post(
            f"{BASE}/equipment-coding/segments",
            {"segment": "deviceType", "code": "PUMP", "name": "پمپ ۲"},
            format="json",
            **self.auth,
        )
        self.assertEqual(duplicate.status_code, 409)
        badLength = self.client.post(
            f"{BASE}/equipment-coding/segments",
            {"segment": "unit", "code": "ABC", "name": "x"},
            format="json",
            **self.auth,
        )
        self.assertEqual(badLength.status_code, 422)

    # -- registration --------------------------------------------------------------
    def testFreeCodesStayAllowedUntilTheStandardIsAdopted(self) -> None:
        self.assertEqual(self.register("PUMP-01").status_code, 201)

    def testRegistrationEnforcesTheStandardOnceAdopted(self) -> None:
        self.seed()
        self.assertEqual(self.register("PUMP-02").status_code, 422)
        self.assertEqual(self.register("1-XX-01-FILL-01").status_code, 422)  # unknown unit
        self.assertEqual(self.register("1-VI-01-ZZZZ-01").status_code, 422)  # unknown type
        self.assertEqual(self.register("1-VI-00-FILL-01").status_code, 422)  # line 00
        ok = self.register("1-vi-01-fill-01")
        self.assertEqual(ok.status_code, 201, ok.content)
        self.assertTrue(
            DeviceModel.objects.filter(tenantId=self.tenantId, code="1-VI-01-FILL-01").exists()
        )
        self.assertEqual(self.register("1-VI-01-FILL-01").status_code, 409)

    def testSuggestReturnsTheNextFreeCounter(self) -> None:
        self.seed()
        query = {"building": "1", "unit": "VI", "line": "1", "deviceType": "FILL"}
        first = self.client.get(f"{BASE}/equipment-coding/suggest", query, **self.auth)
        self.assertEqual(first.status_code, 200, first.content)
        self.assertEqual(first.json()["data"]["code"], "1-VI-01-FILL-01")
        self.register("1-VI-01-FILL-01")
        self.register("1-VI-01-FILL-03")
        second = self.client.get(f"{BASE}/equipment-coding/suggest", query, **self.auth).json()["data"]
        self.assertEqual(second["code"], "1-VI-01-FILL-02")
        self.assertEqual(second["usedCounters"], ["01", "03"])
        bad = self.client.get(
            f"{BASE}/equipment-coding/suggest", {**query, "unit": "QQ"}, **self.auth
        )
        self.assertEqual(bad.status_code, 422)

    def testACodeInUseCannotBeDeletedOrRecoded(self) -> None:
        self.seed()
        self.register("1-SA-01-PRSS-01")
        prss = EquipmentCodeSegmentModel.objects.get(
            tenantId=self.tenantId, segment="deviceType", code="PRSS", deletedAt__isnull=True
        )
        deleted = self.client.delete(f"{BASE}/equipment-coding/segments/{prss.id}", **self.auth)
        self.assertEqual(deleted.status_code, 422)
        recoded = self.client.patch(
            f"{BASE}/equipment-coding/segments/{prss.id}",
            {"segment": "deviceType", "code": "PRES", "name": "پرس قرص"},
            format="json",
            **self.auth,
        )
        self.assertEqual(recoded.status_code, 422)
        renamed = self.client.patch(
            f"{BASE}/equipment-coding/segments/{prss.id}",
            {"segment": "deviceType", "code": "PRSS", "name": "پرس قرص روتاری"},
            format="json",
            **self.auth,
        )
        self.assertEqual(renamed.status_code, 200, renamed.content)
        unused = EquipmentCodeSegmentModel.objects.get(
            tenantId=self.tenantId, segment="deviceType", code="MILL", deletedAt__isnull=True
        )
        gone = self.client.delete(f"{BASE}/equipment-coding/segments/{unused.id}", **self.auth)
        self.assertEqual(gone.status_code, 200, gone.content)
