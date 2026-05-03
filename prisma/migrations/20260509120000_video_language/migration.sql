-- CreateEnum
CREATE TYPE "VideoLanguage" AS ENUM ('hi', 'hinglish', 'en');

-- AlterTable
ALTER TABLE "Video" ADD COLUMN "language" "VideoLanguage" NOT NULL DEFAULT 'hinglish';
