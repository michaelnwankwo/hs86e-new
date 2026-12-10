import type { Metadata } from "next";
import { canonical } from "@/lib/seo";
import { FindTicketsForm } from "@/components/ticketing/FindTicketsForm";
import { IssuingWallet } from "@/components/ticketing/IssuingWallet";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "My Passes & Ticket Wallet | Hot Since 86",
  description: "Look up passes with a Ticket ID or a keyed Order ID.",
  alternates: canonical("/tickets"),
};

export default async function TicketsPage({
  searchParams,
}: {
  searchParams: Promise<{
    order?: string;
    key?: string;
    ticket?: string;
    ticketId?: string;
  }>;
}) {
  const q = await searchParams;
  const ticket = q.ticketId || q.ticket;

  return (
    <div className="mx-auto w-full max-w-3xl">
      <div className="mb-5 sm:mb-6">
        <h1 className="font-display text-3xl text-[#F8FAFC]">Ticket wallet</h1>
        <p className="mt-2 text-sm text-[#D4AF37]/80">
          Look up with a Ticket ID or an Order ID and its checkout key. Share or transfer
          individual passes from a bulk order.
        </p>
      </div>

      <FindTicketsForm initialOrder={q.order} initialOrderKey={q.key} initialTicket={ticket} />

      <p className="mb-6 mt-2 text-center text-xs text-[#D4AF37]/60">
        Passes bought on this phone stay collapsed here. Tap a row to show its QR. Copy the Ticket
        ID or share a direct pass link with a guest.
      </p>

      <IssuingWallet order={q.order ?? ""} orderKey={q.key} ticket={ticket} />
    </div>
  );
}
