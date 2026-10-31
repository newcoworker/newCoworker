/**
 * Last resort when a NEW flow timezone is about to be saved and neither the
 * business nor the flow's own time window named a zone.
 *
 * America/New_York, not UTC and not America/Phoenix. These fields are
 * wall-clock windows (09:00-17:00, quiet hours, a daily send). UTC would put
 * "business hours" overnight for a US tenant. Phoenix does not observe
 * daylight saving, so copying it onto a Toronto or New York business shifts
 * every window by an hour for half the year, and it was the old hardcoded
 * default that leaked one editor's home zone into other tenants. Eastern is
 * the most common US zone.
 */
export const FLOW_TIMEZONE_LAST_RESORT = "America/New_York";
