import type { Metadata } from "next";
import { LuxuryHomesPageBody } from "@/components/marketing/luxury-homes-page-body";
import { PalmsPlaceListingAuthority } from "@/components/seo/palms-place-listing-authority";
import { buildPageMetadata } from "@/lib/metadata-helpers";
import { siteContact } from "@/lib/site-contact";

export const metadata: Metadata = buildPageMetadata({
  path: "/luxury-homes",
  title: "Las Vegas luxury homes for sale | Summerlin & Henderson",
  description: `Luxury homes and estates in Summerlin, Henderson, and the Las Vegas valley—compare with Palms Place high-rises. ${siteContact.buyerSpecialistName}, REALTOR®.`,
  // Off-topic for Palms Place: keep live, keep links followed, keep out of Google's index.
  extras: { robots: { index: false, follow: true } },
});

export default function LuxuryHomesPage() {
  return (
    <>
      <LuxuryHomesPageBody />
      <PalmsPlaceListingAuthority pathname="/luxury-homes" />
    </>
  );
}
