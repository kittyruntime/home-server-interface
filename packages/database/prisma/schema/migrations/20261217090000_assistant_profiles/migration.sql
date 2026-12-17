-- CreateTable
CREATE TABLE "AssistantProfile" (
    "userId" TEXT NOT NULL PRIMARY KEY,
    "model" TEXT NOT NULL DEFAULT '',
    "instructions" TEXT NOT NULL DEFAULT '',
    "readOnly" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AssistantProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- AlterTable
ALTER TABLE "AssistantSettings" ADD COLUMN "instructions" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "AssistantSettings" ADD COLUMN "models" TEXT NOT NULL DEFAULT '[]';
