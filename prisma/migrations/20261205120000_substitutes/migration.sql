-- AlterTable
ALTER TABLE "RegistrationMember" ADD COLUMN     "isSub" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Tournament" ADD COLUMN     "substitutesAllowed" INTEGER;

