-- CreateTable
CREATE TABLE "LoginPage" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT DEFAULT 1,
    "title" TEXT NOT NULL DEFAULT '',
    "message" TEXT NOT NULL DEFAULT '',
    "layout" TEXT NOT NULL DEFAULT 'center',
    "background" TEXT NOT NULL DEFAULT '',
    "clock" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" DATETIME NOT NULL
);
