"use client";

/**
 * Book a live meeting for the contact open on this page.
 *
 * The owner picks a meeting type and an open slot. Name, phone, and email
 * come from the saved contact and are not collected again. The dialog is
 * the same one the bookings page opens for a chosen meeting.
 */

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { ContactBookDialog } from "@/components/dashboard/ContactBookDialog";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function ContactBookAction({
  businessId,
  customerE164,
  contactName,
  contactEmail
}: {
  businessId: string;
  customerE164: string;
  contactName: string;
  contactEmail: string | null;
}) {
  const t = useTranslations("dashboard.contactBook");
  const [open, setOpen] = useState(false);
  const name = contactName.trim();
  const email = contactEmail?.trim() ?? "";
  const ready = name.length > 0 && EMAIL_RE.test(email);

  return (
    <Card>
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-parchment">{t("title")}</h2>
          <p className="mt-0.5 text-xs text-parchment/50">{t("subtitle")}</p>
        </div>
        <Button type="button" variant="secondary" size="sm" onClick={() => setOpen((value) => !value)}>
          {open ? t("close") : t("book")}
        </Button>
      </div>

      {open && !ready ? (
        <p className="mt-3 text-xs text-parchment/70" role="status">
          {name.length === 0 ? t("needsName") : t("needsEmail")}
        </p>
      ) : null}

      {open && ready ? (
        <div className="mt-3">
          <ContactBookDialog
            businessId={businessId}
            contact={{ customerE164, name, email }}
            meeting={null}
          />
        </div>
      ) : null}
    </Card>
  );
}
