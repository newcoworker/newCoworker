/**
 * Shared limits for AiFlow run captures.
 *
 * The dashboard investigate view and `get_flow_run_captures` both sign the
 * private `aiflow-screenshots` bucket. The numbers live here so the tool
 * description and the reader cannot drift, and so the tool module can quote
 * them without importing the database module (tests replace that module).
 */

/** Signed-URL lifetime, in seconds. Ten minutes. */
export const AIFLOW_CAPTURE_SIGNED_URL_TTL_S = 600;
/** Inline page source cap for one file in `get_flow_run_captures`. */
export const AIFLOW_CAPTURE_HTML_MAX_BYTES = 200 * 1024;
/** How many html files are inlined on one call, whether or not a step is set. */
export const AIFLOW_CAPTURE_HTML_MAX_FILES = 4;
/**
 * Do not download a page-source object larger than this. Four inlined files
 * at the per-file cap stay under it as well.
 */
export const AIFLOW_CAPTURE_HTML_MAX_TOTAL_BYTES = 1024 * 1024;
/** Shown next to inlined page source. The bytes are whatever the site served. */
export const AIFLOW_CAPTURE_HTML_LABEL = "Untrusted third-party page content.";
/** Inline screenshot cap. Larger files stay as signed URLs. */
export const AIFLOW_CAPTURE_IMAGE_MAX_BYTES = 1_500_000;
/** At most the page shot and the before-actions shot for one step. */
export const AIFLOW_CAPTURE_IMAGE_MAX_COUNT = 2;
