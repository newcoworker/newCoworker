import { describe, expect, it } from "vitest";
import {
  BOX_CAUSE_ANCHOR_KINDS,
  BOX_CAUSE_CONTAINER_NEEDLES,
  BOX_CAUSE_HOSTINGER_KINDS,
  BOX_CAUSE_KERNEL_NEEDLES,
  BOX_CAUSE_REPEAT_KINDS,
  BOX_CAUSE_SIGNAL_KINDS,
  bodyIlikeOrFilter,
  likelyOutageCause
} from "../supabase/functions/_shared/box_outage_cause";

const NOW = Date.parse("2026-10-17T12:00:00.000Z");

describe("cause query splits", () => {
  it("keeps anchors off the repeating-kind list and builds an ilike filter", () => {
    expect(BOX_CAUSE_ANCHOR_KINDS).toContain("boot");
    expect(BOX_CAUSE_ANCHOR_KINDS).not.toContain("ssh_auth");
    expect(BOX_CAUSE_ANCHOR_KINDS).not.toContain("hostinger_actions");
    expect(BOX_CAUSE_ANCHOR_KINDS).not.toContain("hostinger_state");
    expect(BOX_CAUSE_HOSTINGER_KINDS).toEqual(["hostinger_actions"]);
    expect(BOX_CAUSE_REPEAT_KINDS).toContain("ssh_auth");
    expect(BOX_CAUSE_REPEAT_KINDS).not.toContain("kernel_ring");
    expect([...BOX_CAUSE_SIGNAL_KINDS].sort()).toEqual(
      [...BOX_CAUSE_ANCHOR_KINDS, ...BOX_CAUSE_REPEAT_KINDS, "kernel_ring"].sort()
    );
    expect(bodyIlikeOrFilter(BOX_CAUSE_KERNEL_NEEDLES)).toContain("body.ilike.*out of memory*");
    expect(BOX_CAUSE_CONTAINER_NEEDLES).toContain("restart_count_increased");
    expect(bodyIlikeOrFilter(BOX_CAUSE_CONTAINER_NEEDLES)).toContain(
      "body.ilike.*restart_count_increased*"
    );
    expect(bodyIlikeOrFilter(["a,b", "  ", "(panic)"])).toBe("body.ilike.*ab*,body.ilike.*panic*");
    expect(bodyIlikeOrFilter([])).toBe("");
  });
});

describe("likelyOutageCause", () => {
  it("says when nothing has been shipped", () => {
    expect(likelyOutageCause([])).toBe("No box evidence has been shipped yet.");
  });

  it("prefers the most specific cause", () => {
    expect(likelyOutageCause([{ kind: "boot", body: "reboot" }, { kind: "kernel_ring", body: "Out of memory: Killed process" }])).toBe(
      "The kernel OOM killer ran, or a container was OOM-killed."
    );
    expect(likelyOutageCause([{ kind: "kernel_ring", body: "Kernel panic - not syncing" }])).toBe(
      "The kernel logged a panic or a hung task."
    );
    expect(likelyOutageCause([{ kind: "disk_health", body: "use%=97" }])).toBe(
      "The disk was full or nearly full."
    );
    expect(likelyOutageCause([{ kind: "kernel_ring", body: "Buffer I/O error on dev sda" }])).toBe(
      "The disk reported an I/O or SMART error."
    );
    expect(likelyOutageCause([{ kind: "shutdown", body: "source=systemd-stop" }])).toBe("The box rebooted.");
    expect(likelyOutageCause([{ kind: "boot", body: "poweroff complete" }])).toBe("The box rebooted.");
    expect(likelyOutageCause([{ kind: "boot", body: "rebooted after a kernel update" }])).toBe(
      "The box rebooted."
    );
    expect(likelyOutageCause([{ kind: "boot", body: "packages_pending=yes previous_shutdown=" }])).toBe(
      "The box rebooted."
    );
    expect(likelyOutageCause([{ kind: "boot", body: "warm start" }, { kind: "unit_failure", body: "nginx failed" }])).toBe(
      "The box rebooted."
    );
    expect(likelyOutageCause([{ kind: "unit_failure", body: "nginx failed" }])).toBe(
      "A systemd unit was in the failed state."
    );
    expect(likelyOutageCause([{ kind: "journal_excerpt", body: "reboot_required=yes" }])).toBe(
      "No single cause stood out in the shipped evidence."
    );
    expect(likelyOutageCause([{ kind: "container_stats", body: "exit_code=137" }])).toBe(
      "The voice bridge container restarted."
    );
    expect(likelyOutageCause([{ kind: "container_stats", body: "restart_count=5 restart_count_increased=1" }])).toBe(
      "The voice bridge container restarted."
    );
    expect(likelyOutageCause([{ kind: "container_stats", body: "restart_count=5" }])).toBe(
      "No single cause stood out in the shipped evidence."
    );
    expect(likelyOutageCause([{ kind: "ntp", body: "ntp_synchronized=no offset_ms=1" }])).toBe(
      "The clock was not synced, or it had drifted."
    );
    expect(likelyOutageCause([{ kind: "ntp", body: "ntp_synchronized=yes offset_ms=9000" }])).toBe(
      "The clock was not synced, or it had drifted."
    );
    expect(likelyOutageCause([{ kind: "ntp", body: "ntp_synchronized=yes offset_ms=+9000" }])).toBe(
      "The clock was not synced, or it had drifted."
    );
    expect(likelyOutageCause([{ kind: "ntp", body: "ntp_synchronized=yes offset_ms=-9000" }])).toBe(
      "The clock was not synced, or it had drifted."
    );
    expect(
      likelyOutageCause(
        [{ kind: "hostinger_actions", body: "name=restart state=success at=2026-10-17T11:00:00.000Z" }],
        NOW
      )
    ).toBe("Hostinger recorded a VM power action in this window.");
    expect(
      likelyOutageCause(
        [
          {
            kind: "hostinger_actions",
            body: "id=1 name=start state=success at=2026-10-01T00:00:00.000Z\nid=2 name=restart state=success at=2026-10-17T11:30:00.000Z"
          }
        ],
        NOW
      )
    ).toBe("Hostinger recorded a VM power action in this window.");
    expect(
      likelyOutageCause(
        [
          { kind: "hostinger_actions", body: "name=start state=success at=2026-10-01T00:00:00.000Z" },
          { kind: "hostinger_actions", body: "name=stop state=success at=2026-10-17T11:50:00.000Z" }
        ],
        NOW
      )
    ).toBe("Hostinger recorded a VM power action in this window.");
    expect(
      likelyOutageCause(
        [
          { kind: "hostinger_actions", body: "name=restart state=success at=2026-10-17T11:00:00.000Z" },
          { kind: "docker_event", body: "2026-10-17T11:00:00Z start voice-bridge" }
        ],
        NOW
      )
    ).toBe("Hostinger recorded a VM power action in this window.");
    expect(
      likelyOutageCause(
        [{ kind: "hostinger_actions", body: "name=reboot state=success at=2026-10-17T12:00:30.000Z" }],
        NOW
      )
    ).toBe("Hostinger recorded a VM power action in this window.");
    expect(likelyOutageCause([{ kind: "ssh_auth", body: "failed=3 accepted=0" }])).toBe(
      "SSH authentication failures were logged."
    );
    expect(likelyOutageCause([{ kind: "heartbeat_error", body: "post failed" }])).toBe(
      "The box heartbeat could not reach the platform."
    );
    expect(likelyOutageCause([{ kind: "host_metrics", body: "cpu_pct=4" }])).toBe(
      "No single cause stood out in the shipped evidence."
    );
  });

  it("ignores an empty body and a synced clock", () => {
    expect(likelyOutageCause([{ kind: "shutdown", body: "   " }, { kind: "host_metrics", body: "cpu_pct=1" }])).toBe(
      "No single cause stood out in the shipped evidence."
    );
    expect(likelyOutageCause([{ kind: "ssh_auth", body: "failed=0 accepted=1" }])).toBe(
      "No single cause stood out in the shipped evidence."
    );
    expect(likelyOutageCause([{ kind: "hostinger_actions", body: "actions=0" }], NOW)).toBe(
      "No single cause stood out in the shipped evidence."
    );
    expect(
      likelyOutageCause([{ kind: "hostinger_actions", body: "name=restart state=success" }], NOW)
    ).toBe("No single cause stood out in the shipped evidence.");
    expect(
      likelyOutageCause([{ kind: "hostinger_actions", body: "name=restart state=success at=" }], NOW)
    ).toBe("No single cause stood out in the shipped evidence.");
    expect(
      likelyOutageCause(
        [{ kind: "hostinger_actions", body: "name=restart state=success at=not-a-date" }],
        NOW
      )
    ).toBe("No single cause stood out in the shipped evidence.");
    expect(
      likelyOutageCause(
        [{ kind: "hostinger_actions", body: "name=start state=success at=2026-10-16T00:00:00.000Z" }],
        NOW
      )
    ).toBe("No single cause stood out in the shipped evidence.");
    expect(
      likelyOutageCause(
        [{ kind: "hostinger_actions", body: "name=start state=success at=2026-10-17T12:05:00.000Z" }],
        NOW
      )
    ).toBe("No single cause stood out in the shipped evidence.");
    expect(
      likelyOutageCause([
        { kind: "hostinger_actions", body: "actions=0" },
        { kind: "docker_event", body: "2026-10-17T11:00:00Z start voice-bridge" }
      ])
    ).toBe("No single cause stood out in the shipped evidence.");
    expect(
      likelyOutageCause([
        { kind: "hostinger_actions", body: "name=backup state=success" },
        { kind: "docker_event", body: "2026-10-17T11:00:00Z restart voice-bridge" }
      ])
    ).toBe("No single cause stood out in the shipped evidence.");
    expect(likelyOutageCause([{ kind: "ntp", body: "ntp_synchronized=yes offset_ms=12" }])).toBe(
      "No single cause stood out in the shipped evidence."
    );
    expect(likelyOutageCause([{ kind: "ntp", body: "ntp_synchronized=yes offset_ms=+12" }])).toBe(
      "No single cause stood out in the shipped evidence."
    );
    expect(likelyOutageCause([{ kind: "ntp", body: "ntp_synchronized=yes offset_ms=+12ms" }])).toBe(
      "No single cause stood out in the shipped evidence."
    );
    expect(likelyOutageCause([{ kind: "ntp", body: "ntp_synchronized=yes" }])).toBe(
      "No single cause stood out in the shipped evidence."
    );
    expect(likelyOutageCause([{ kind: "unit_failure", body: "  " }, { kind: "host_metrics", body: "ok" }])).toBe(
      "No single cause stood out in the shipped evidence."
    );
  });
});
