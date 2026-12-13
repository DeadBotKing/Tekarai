from django.db import migrations, models


class Migration(migrations.Migration):
    """Fixed-date PM schedules, responsible person and the electronic PM form."""

    dependencies = [
        ("maintenance", "0025_equipmentCoding"),
    ]

    operations = [
        migrations.AddField(
            model_name="pmplanmodel",
            name="scheduleMode",
            field=models.CharField(default="interval", max_length=16),
        ),
        migrations.AddField(
            model_name="pmplanmodel",
            name="startOn",
            field=models.DateField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name="pmplanmodel",
            name="responsiblePersonnelId",
            field=models.UUIDField(blank=True, db_index=True, null=True),
        ),
        migrations.AddField(
            model_name="pmplanmodel",
            name="lastCycleDueOn",
            field=models.DateField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name="pmexecutionmodel",
            name="checklistResults",
            field=models.JSONField(blank=True, default=list),
        ),
        migrations.AddField(
            model_name="pmexecutionmodel",
            name="performedByPersonnelId",
            field=models.UUIDField(blank=True, db_index=True, null=True),
        ),
        migrations.AddField(
            model_name="pmexecutionmodel",
            name="startTime",
            field=models.CharField(blank=True, default="", max_length=5),
        ),
        migrations.AddField(
            model_name="pmexecutionmodel",
            name="endTime",
            field=models.CharField(blank=True, default="", max_length=5),
        ),
    ]
