-- CreateTable
CREATE TABLE "MetricThreshold" (
    "metric" TEXT NOT NULL PRIMARY KEY,
    "warning" REAL,
    "critical" REAL,
    "minutes" INTEGER NOT NULL DEFAULT 5,
    "updatedAt" DATETIME NOT NULL
);

-- The disk usage levels someone set are kept; without any, no alert is set.
INSERT INTO "MetricThreshold" ("metric", "warning", "critical", "minutes", "updatedAt")
SELECT 'diskUsage', "diskUsageWarningPercent", "diskUsageCriticalPercent", 5, CURRENT_TIMESTAMP FROM "AlertThreshold" WHERE "id" = 'default';
