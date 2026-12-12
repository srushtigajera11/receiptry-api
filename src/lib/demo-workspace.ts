// What a one-click demo workspace contains (pure: no database, no storage).
//
// Every "Try the demo" click gets its own organization, so visitors never see
// or break each other's data. The documents cover the whole workflow: two to
// review (one with a total that doesn't add up), two approved, one failed
// (Retry runs the real OCR), one waiting to be processed (Process runs the
// real OCR) and one archived. All invoices are synthetic (spec §7), with
// checksum-valid GSTINs so the only warning a reviewer sees is the deliberate one.

import type { SampleInvoice } from "./sample-pdf.ts";

export const DEMO_LIFETIME_HOURS = 24;
export const DEMO_EMAIL_DOMAIN = "demo.receiptry.invalid";
export const DEMO_ORGANIZATION_NAME = "Demo workspace";

type DemoStatus = "uploaded" | "needs_review" | "approved" | "failed" | "archived";

export type DemoDocument = {
  filename: string;
  status: DemoStatus;
  uploadedAt: Date;
  invoice: SampleInvoice;
  /** Fields whose stored value is a deliberate misread (shown with low confidence). */
  misread?: ("totalMinor")[];
  /** The extracted values (null when extraction hasn't run or failed). */
  expense: null | {
    supplierName: string;
    supplierTaxId: string | null;
    documentNumber: string | null;
    issueDate: Date;
    currencyCode: string;
    subtotalMinor: number;
    taxMinor: number;
    totalMinor: number;
  };
};

const DAY_MS = 24 * 60 * 60 * 1000;

function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

/** YYYY-MM-DD in UTC, as the PDF generator and the date columns expect. */
function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function subtotal(invoice: SampleInvoice): number {
  return invoice.lines.reduce((sum, line) => sum + line.quantity * line.unitMinor, 0);
}

/** The extracted values a correct read of this invoice gives. */
function readOf(invoice: SampleInvoice, supplierTaxId: string | null): NonNullable<DemoDocument["expense"]> {
  const sub = subtotal(invoice);
  return {
    supplierName: invoice.supplier,
    supplierTaxId,
    documentNumber: invoice.documentNumber,
    issueDate: new Date(`${invoice.issueDate}T00:00:00Z`),
    currencyCode: "INR",
    subtotalMinor: sub,
    taxMinor: invoice.taxMinor,
    totalMinor: sub + invoice.taxMinor,
  };
}

export function demoEmail(randomHex: string): string {
  return `demo-${randomHex}@${DEMO_EMAIL_DOMAIN}`;
}

export function demoExpiresAt(now: Date): Date {
  return new Date(now.getTime() + DEMO_LIFETIME_HOURS * 60 * 60 * 1000);
}

export function isDemoExpired(expiresAt: Date | null, now: Date): boolean {
  return expiresAt !== null && expiresAt.getTime() <= now.getTime();
}

export function buildDemoDocuments(now: Date): DemoDocument[] {
  const officeWorld: SampleInvoice = {
    supplier: "Office World Supplies",
    supplierAddress: "MG Road, Bengaluru - GSTIN 29ABCDE1234F1ZW",
    documentNumber: "INV-0451",
    issueDate: isoDate(daysBefore(now, 3)),
    taxLabel: "GST 18%",
    taxMinor: 44100,
    lines: [
      { description: "A4 copier paper (box of 5 reams)", quantity: 10, unitMinor: 12500 },
      { description: "Laser toner cartridge", quantity: 2, unitMinor: 45000 },
      { description: "Heavy-duty stapler", quantity: 3, unitMinor: 10000 },
    ],
  };
  const cafe: SampleInvoice = {
    supplier: "Cafe Mocha Bistro",
    supplierAddress: "Linking Road, Bandra West, Mumbai",
    documentNumber: null,
    issueDate: isoDate(daysBefore(now, 2)),
    taxLabel: "GST 5%",
    taxMinor: 6750,
    lines: [
      { description: "Business lunch set", quantity: 4, unitMinor: 28000 },
      { description: "Fresh lime soda", quantity: 4, unitMinor: 5750 },
    ],
  };
  const fastNet: SampleInvoice = {
    supplier: "FastNet Broadband",
    supplierAddress: "Cyber City, Gurugram - GSTIN 06FNBPL5521K1ZY",
    documentNumber: "FB-1029384",
    issueDate: isoDate(daysBefore(now, 12)),
    taxLabel: "GST 18%",
    taxMinor: 15246,
    lines: [{ description: "Fibre 200 Mbps plan - monthly", quantity: 1, unitMinor: 84700 }],
  };
  const quickShip: SampleInvoice = {
    supplier: "QuickShip Logistics",
    supplierAddress: "Andheri East, Mumbai - GSTIN 27QSLPL7890Q1Z3",
    documentNumber: "QS-7890",
    issueDate: isoDate(daysBefore(now, 20)),
    taxLabel: "GST 18%",
    taxMinor: 8100,
    lines: [{ description: "Express parcel delivery (intercity)", quantity: 3, unitMinor: 15000 }],
  };
  const printPro: SampleInvoice = {
    supplier: "PrintPro Cartridges",
    supplierAddress: "Okhla Phase II, New Delhi",
    documentNumber: "PP-55120",
    issueDate: isoDate(daysBefore(now, 1)),
    taxLabel: "GST 18%",
    taxMinor: 13680,
    lines: [{ description: "Toner cartridge 26A (black)", quantity: 2, unitMinor: 38000 }],
  };
  const cloudNest: SampleInvoice = {
    supplier: "CloudNest Hosting",
    supplierAddress: "Hitec City, Hyderabad - GSTIN 36CNHPL1029D1ZC",
    documentNumber: "CNH-10293",
    issueDate: isoDate(daysBefore(now, 1)),
    taxLabel: "GST 18%",
    taxMinor: 50400,
    lines: [
      { description: "VPS 4 vCPU / 8 GB - monthly", quantity: 1, unitMinor: 250000 },
      { description: "Daily backups add-on", quantity: 1, unitMinor: 30000 },
    ],
  };
  const lakeview: SampleInvoice = {
    supplier: "Lakeview Residency",
    supplierAddress: "Lake Road, Lonavala",
    documentNumber: "LR-88213",
    issueDate: isoDate(daysBefore(now, 40)),
    taxLabel: "GST 12%",
    taxMinor: 144000,
    lines: [{ description: "Deluxe room (room-nights, team offsite)", quantity: 8, unitMinor: 150000 }],
  };

  return [
    {
      filename: "office-supplies-invoice.pdf",
      status: "needs_review",
      uploadedAt: daysBefore(now, 2),
      invoice: officeWorld,
      expense: readOf(officeWorld, "29ABCDE1234F1ZW"),
    },
    {
      filename: "client-lunch-receipt.pdf",
      status: "needs_review",
      uploadedAt: daysBefore(now, 1),
      invoice: cafe,
      // A misread total: the receipt says Rs. 1,417.50, the read says 1,525.00,
      // so the "subtotal + tax = total" check has something to catch.
      expense: { ...readOf(cafe, null), totalMinor: 152500 },
      misread: ["totalMinor"],
    },
    {
      filename: "internet-bill.pdf",
      status: "approved",
      uploadedAt: daysBefore(now, 11),
      invoice: fastNet,
      expense: readOf(fastNet, "06FNBPL5521K1ZY"),
    },
    {
      filename: "courier-charges.pdf",
      status: "approved",
      uploadedAt: daysBefore(now, 19),
      invoice: quickShip,
      expense: readOf(quickShip, "27QSLPL7890Q1Z3"),
    },
    {
      filename: "printer-toner.pdf",
      status: "failed",
      uploadedAt: daysBefore(now, 1),
      invoice: printPro,
      expense: null,
    },
    {
      filename: "cloud-hosting-invoice.pdf",
      status: "uploaded",
      uploadedAt: now,
      invoice: cloudNest,
      expense: null,
    },
    {
      filename: "team-offsite-hotel.pdf",
      status: "archived",
      uploadedAt: daysBefore(now, 38),
      invoice: lakeview,
      expense: readOf(lakeview, null),
    },
  ];
}
