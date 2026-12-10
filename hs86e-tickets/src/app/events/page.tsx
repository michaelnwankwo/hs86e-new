import { EventList } from "@/components/ticketing/EventList";
import { listEventsResult, type CatalogResult } from "@/services/catalog";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata = {
  title: "Events",
};

export default async function EventsIndexPage() {
  // listEventsResult() is designed to never reject; this guard ensures the
  // events index renders its branded fallback UI even in the worst case.
  const catalog = await listEventsResult().catch((err) => {
    console.error("[hs86e] /events rendered with fallback catalog:", err);
    return {
      events: [] as CatalogResult["events"],
      source: "wordpress" as const,
      error: "Events are temporarily unavailable. Please check back shortly.",
    };
  });

  return (
    <div className="mx-auto w-full max-w-3xl">
      <div className="mb-5 sm:mb-6">
        <h1 className="font-display text-3xl text-[#F8FAFC]">Events</h1>
        <p className="mt-2 text-sm text-[#D4AF37]/80">Curated gatherings and upcoming live experiences.</p>
      </div>
      <EventList initial={catalog} />
    </div>
  );
}
