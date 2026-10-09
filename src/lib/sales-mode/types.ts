/** Which coworker surface is about to speak. */
export type SalesModeSurface = "voice_inbound" | "voice_outbound" | "sms";

/** One owner override row from agent_tool_settings. */
export type SalesModeToolOverride = {
  agent_key: string;
  tool_key: string;
  enabled: boolean;
};

/**
 * Live facts the playbook and the prompt are filled from.
 * Prices are not stored here. HQ pricing is rendered from plan config.
 */
export type SalesModeFacts = {
  businessId: string;
  businessName: string;
  businessType: string | null;
  websiteUrl: string | null;
  isHq: boolean;
  /** calendar_find_slots AND calendar_book_appointment are on for phone. */
  voiceBooks: boolean;
  /** Same pair, for text. */
  smsBooks: boolean;
  /**
   * Public booking URL when that page is enabled. A page with two or more
   * meetings on the menu uses the first meeting's direct link instead of
   * the chooser. Null when the page is off or has no public ref.
   */
  bookingUrl: string | null;
  /** transfer_to_owner can actually ring a person (enabled and a forward number). */
  warmTransfer: boolean;
};
