-- AlterTable
ALTER TABLE "Video" ADD COLUMN "publishAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Video_userId_publishAt_idx" ON "Video"("userId", "publishAt");
