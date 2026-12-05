import { getTranslations } from "next-intl/server";
import { SidebarCustomizer } from "@/components/dashboard/SidebarCustomizer";
import { getSidebarLayout, mergeSidebarLayout } from "@/lib/dashboard/sidebar-prefs";
import { filterSidebarItemsForBusiness } from "@/lib/dashboard/sidebar-items";
import { listPublicMetaConnections } from "@/lib/db/meta-connections";
import { getPublicWhatsAppConnection } from "@/lib/db/whatsapp-connections";
import { loadSettingsContext, SettingsPageShell } from "../_shared";

export const dynamic = "force-dynamic";

export default async function SidebarSettingsPage() {
  const t = await getTranslations("dashboard.settings");
  const { user, business } = await loadSettingsContext();

  // Same conditional-item filter as the dashboard layout: a business
  // without an active Meta/WhatsApp connection never sees the Messenger/
  // WhatsApp entries, in the nav or in this editor. Every Meta connection
  // counts, not just the first row: a paused first Page must not hide the
  // entries when a second Page is live.
  let metaConnected = false;
  let whatsappConnected = false;
  if (business?.id) {
    const metaConnections = await listPublicMetaConnections(business.id).catch(() => []);
    metaConnected = metaConnections.some(
      (connection) => connection.status === "active" && connection.is_active === true
    );
    const whatsappConnection = await getPublicWhatsAppConnection(business.id).catch(() => null);
    whatsappConnected = whatsappConnection?.is_active === true;
  }
  const layout = filterSidebarItemsForBusiness(await getSidebarLayout(user.userId), {
    metaConnected,
    whatsappConnected
  });
  // Same connection filter over the untouched catalog, what "Reset to
  // default" restores in the editor without a round-trip re-render.
  const defaultLayout = filterSidebarItemsForBusiness(mergeSidebarLayout([]), {
    metaConnected,
    whatsappConnected
  });

  return (
    <SettingsPageShell
      title={t("hubSidebarTitle")}
      blurb={t("sidebarPageBlurb")}
    >
      <SidebarCustomizer initialLayout={layout} defaultLayout={defaultLayout} />
    </SettingsPageShell>
  );
}
