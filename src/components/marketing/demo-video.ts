/**
 * Homepage demo clip.
 *
 * To change the video, replace public/marketing/demo.mp4 and keep this
 * filename, or point DEMO_VIDEO_SRC at another .mp4 or .webm under public/.
 * Use H.264 video in an mp4 so every browser can play it. The player reads
 * the length from the file, so the time badge updates on its own.
 */
export const DEMO_VIDEO_SRC = "/marketing/demo.mp4";

/**
 * Where the preview sits, in seconds. Playback starts here too, so a
 * fade-from-black opening stays skipped. This clip uses 2. Set 0 when a
 * new clip should show and play its first frame.
 */
export const DEMO_VIDEO_POSTER_AT = 2;
