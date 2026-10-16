/**
 * Shared HTTP budget for dashboard chat, including the browser extension.
 *
 * The extension and the dashboard page increment the same per-business
 * bucket, so opening the side panel cannot be used to dodge the cap.
 * This is the request cap, not the AI spend meter. Spend still goes
 * through the same chat snapshot the dashboard turn reads.
 */
export const DASHBOARD_CHAT_RATE = { interval: 5 * 60 * 1000, maxRequests: 30 } as const;
