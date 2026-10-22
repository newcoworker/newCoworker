/**
 * Upcoming bookings on /dashboard/bookings label the guest, and link to the
 * contact page when this business has that person.
 *
 * Order: linked contact display name, the booking's own guest name, email,
 * and only then the phone. A linked contact is the row whose customer_e164
 * is the attendee key. Anything else is one batched phone-alias lookup and
 * one batched email lookup, scoped to the same business. No match is plain
 * text.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const defaultClient = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServiceClient: (...args: unknown[]) => defaultClient(...args)
}));

import {
  labelUpcomingGuestWithoutContact,
  resolveUpcomingBookingGuests
} from "@/lib/booking-page/upcoming-guests";

const BIZ = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

type Contact = {
  customer_e164: string;
  display_name: string | null;
  email: string | null;
  alias_e164s: string[] | null;
};

type Chain = {
  table: string;
  calls: Array<{ method: string; args: unknown[] }>;
};

function scripted(results: Array<{ data: unknown; error: { message: string } | null }>) {
  const chains: Chain[] = [];
  const db = {
    from: vi.fn((table: string) => {
      const calls: Chain["calls"] = [];
      const result = results.shift() ?? { data: [], error: null };
      const builder: Record<string, unknown> = {};
      for (const method of ["select", "eq", "or", "in", "limit"]) {
        builder[method] = (...args: unknown[]) => {
          calls.push({ method, args });
          return builder;
        };
      }
      builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(result).then(resolve, reject);
      chains.push({ table, calls });
      return builder;
    })
  };
  return { db, chains };
}

function contact(partial: Partial<Contact> & Pick<Contact, "customer_e164">): Contact {
  return {
    display_name: null,
    email: null,
    alias_e164s: null,
    ...partial
  };
}

function booking(partial: {
  id?: string;
  attendee_key: string;
  attendee_name?: string | null;
  attendee_email?: string | null;
}) {
  return {
    id: partial.id ?? "book-1",
    attendee_key: partial.attendee_key,
    attendee_name: partial.attendee_name ?? null,
    attendee_email: partial.attendee_email ?? null,
    start_at: "2026-12-01T15:00:00.000Z",
    zoom_meeting_id: null as string | null
  };
}

function expectScoped(chains: Chain[]) {
  expect(chains.length).toBeGreaterThan(0);
  for (const chain of chains) {
    expect(chain.table).toBe("contacts");
    expect(chain.calls).toContainEqual({ method: "eq", args: ["business_id", BIZ] });
    expect(chain.calls).toContainEqual({ method: "limit", args: [1000] });
  }
}

beforeEach(() => {
  defaultClient.mockReset();
});

describe("resolveUpcomingBookingGuests", () => {
  it("labels from the booking itself when no contact lookup ran", () => {
    expect(
      labelUpcomingGuestWithoutContact(
        booking({
          attendee_key: "phone:+17196960714",
          attendee_name: "Pat",
          attendee_email: "pat@example.com"
        })
      )
    ).toMatchObject({ guest_label: "Pat", contact_href: null });
    expect(
      labelUpcomingGuestWithoutContact(
        booking({ attendee_key: "phone:+17196960714", attendee_email: "pat@example.com" })
      ).guest_label
    ).toBe("pat@example.com");
    expect(
      labelUpcomingGuestWithoutContact(booking({ attendee_key: "phone:+17196960714" })).guest_label
    ).toBe("+17196960714");
  });

  it("returns nothing and does not query when the page is empty", async () => {
    const { db } = scripted([]);
    await expect(resolveUpcomingBookingGuests(BIZ, [], db as never)).resolves.toEqual([]);
    expect(db.from).not.toHaveBeenCalled();
    expect(defaultClient).not.toHaveBeenCalled();
  });

  it("uses the service client when none is injected", async () => {
    const { db, chains } = scripted([{ data: [], error: null }]);
    defaultClient.mockResolvedValue(db);
    const [row] = await resolveUpcomingBookingGuests(BIZ, [
      booking({ attendee_key: "phone:+17196960714", attendee_name: "Pat" })
    ]);
    expect(defaultClient).toHaveBeenCalledOnce();
    expect(row?.guest_label).toBe("Pat");
    expect(row?.contact_href).toBeNull();
    expectScoped(chains);
  });

  it("prefers the linked contact's display name and links to that contact", async () => {
    const { db, chains } = scripted([
      {
        data: [
          contact({
            customer_e164: "+17196960714",
            display_name: "Ada Lovelace",
            email: "ada@example.com",
            alias_e164s: ["+19995550000"]
          })
        ],
        error: null
      }
    ]);
    const [row] = await resolveUpcomingBookingGuests(
      BIZ,
      [
        booking({
          attendee_key: "phone:+17196960714",
          attendee_name: "Booking Name",
          attendee_email: "other@example.com"
        })
      ],
      db as never
    );
    expect(row).toMatchObject({
      guest_label: "Ada Lovelace",
      contact_href: "/dashboard/customers/%2B17196960714"
    });
    // Linked, so the email on the booking is not a second query.
    expect(chains).toHaveLength(1);
    expect(chains[0]?.calls).toContainEqual({
      method: "or",
      args: ["customer_e164.in.(+17196960714),alias_e164s.ov.{+17196960714}"]
    });
    expectScoped(chains);
  });

  it("keeps the linked contact when the display name is blank, and still links", async () => {
    const { db, chains } = scripted([
      {
        data: [contact({ customer_e164: "+17196960714", display_name: "   " })],
        error: null
      }
    ]);
    const [row] = await resolveUpcomingBookingGuests(
      BIZ,
      [
        booking({
          attendee_key: "phone:+17196960714",
          attendee_name: "Pat Visitor",
          attendee_email: "ada@example.com"
        })
      ],
      db as never
    );
    expect(row).toMatchObject({
      guest_label: "Pat Visitor",
      contact_href: "/dashboard/customers/%2B17196960714"
    });
    expect(chains).toHaveLength(1);
  });

  it("prefers a primary contact over a merge alias, and keeps the first copy of a primary", async () => {
    const { db, chains } = scripted([
      {
        data: [
          contact({
            customer_e164: "+17196960714",
            display_name: "Primary",
            alias_e164s: null
          }),
          contact({
            customer_e164: "+19995550000",
            display_name: "Alias",
            alias_e164s: ["+17196960714", "+10000000000"]
          }),
          contact({ customer_e164: "+17196960714", display_name: "Later" })
        ],
        error: null
      }
    ]);
    const [row] = await resolveUpcomingBookingGuests(
      BIZ,
      [booking({ attendee_key: "phone:+17196960714", attendee_name: "Guest Name" })],
      db as never
    );
    expect(row?.guest_label).toBe("Primary");
    expect(row?.contact_href).toBe("/dashboard/customers/%2B17196960714");
    expect(chains).toHaveLength(1);
  });

  it("links a merged-away phone to the surviving contact", async () => {
    const { db } = scripted([
      {
        data: [
          contact({
            customer_e164: "+15550001111",
            display_name: "Surviving",
            alias_e164s: ["+17196960714"]
          })
        ],
        error: null
      }
    ]);
    const [row] = await resolveUpcomingBookingGuests(
      BIZ,
      [booking({ attendee_key: "phone:+17196960714", attendee_name: "Old" })],
      db as never
    );
    expect(row).toMatchObject({
      guest_label: "Surviving",
      contact_href: "/dashboard/customers/%2B15550001111"
    });
  });

  it("breaks an alias tie by the smaller contact key, either row order", async () => {
    const largerFirst = scripted([
      {
        data: [
          contact({
            customer_e164: "+20000000000",
            display_name: "Larger",
            alias_e164s: ["+17196960714"]
          }),
          contact({
            customer_e164: "+10000000000",
            display_name: "Smaller",
            alias_e164s: ["+17196960714"]
          })
        ],
        error: null
      }
    ]);
    const [replaced] = await resolveUpcomingBookingGuests(
      BIZ,
      [booking({ attendee_key: "phone:+17196960714" })],
      largerFirst.db as never
    );
    expect(replaced?.guest_label).toBe("Smaller");

    const smallerFirst = scripted([
      {
        data: [
          contact({
            customer_e164: "+10000000000",
            display_name: "Smaller",
            alias_e164s: ["+17196960714"]
          }),
          contact({
            customer_e164: "+20000000000",
            display_name: "Larger",
            alias_e164s: ["+17196960714"]
          })
        ],
        error: null
      }
    ]);
    const [kept] = await resolveUpcomingBookingGuests(
      BIZ,
      [booking({ attendee_key: "phone:+17196960714" })],
      smallerFirst.db as never
    );
    expect(kept?.guest_label).toBe("Smaller");
  });

  it("links an email-keyed contact and encodes the key in the path", async () => {
    const { db, chains } = scripted([
      {
        data: [
          contact({
            customer_e164: "email:ada@example.com",
            display_name: "Ada",
            email: "ada@example.com"
          })
        ],
        error: null
      }
    ]);
    const [row] = await resolveUpcomingBookingGuests(
      BIZ,
      [booking({ attendee_key: "email:Ada@Example.com", attendee_name: "Typed" })],
      db as never
    );
    expect(row).toMatchObject({
      guest_label: "Ada",
      contact_href: "/dashboard/customers/email%3Aada%40example.com"
    });
    expect(chains[0]?.calls).toContainEqual({
      method: "in",
      args: ["customer_e164", ["email:ada@example.com"]]
    });
    expectScoped(chains);
  });

  it("batches every phone on the page into one query and skips an unsafe key", async () => {
    const { db, chains } = scripted([{ data: [], error: null }]);
    const rows = await resolveUpcomingBookingGuests(
      BIZ,
      [
        booking({ id: "a", attendee_key: "phone:+17190000003" }),
        booking({ id: "b", attendee_key: "phone:+17190000001", attendee_name: "Pat" }),
        booking({ id: "c", attendee_key: "phone:73339" }),
        booking({ id: "bad", attendee_key: "phone:abc,def" }),
        booking({ id: "a2", attendee_key: "phone:+17190000001" })
      ],
      db as never
    );
    expect(chains).toHaveLength(1);
    expect(chains[0]?.calls).toContainEqual({
      method: "or",
      args: [
        "customer_e164.in.(+17190000001,+17190000003,73339),alias_e164s.ov.{+17190000001,+17190000003,73339}"
      ]
    });
    expect(String(chains[0]?.calls.find((call) => call.method === "or")?.args[0])).not.toContain("abc");
    expect(rows.find((row) => row.id === "bad")?.guest_label).toBe("abc,def");
    expect(rows.find((row) => row.id === "b")?.guest_label).toBe("Pat");
    expectScoped(chains);
  });

  it("loads a phone and an email key together, and does not email-scan once both are linked", async () => {
    const { db, chains } = scripted([
      { data: [contact({ customer_e164: "+17196960714", display_name: "Phone Person" })], error: null },
      {
        data: [contact({ customer_e164: "email:ada@example.com", display_name: "Email Person" })],
        error: null
      }
    ]);
    const rows = await resolveUpcomingBookingGuests(
      BIZ,
      [
        booking({ id: "phone", attendee_key: "phone:+17196960714", attendee_email: "other@example.com" }),
        booking({ id: "email", attendee_key: "email:ada@example.com" })
      ],
      db as never
    );
    expect(rows.map((row) => row.guest_label)).toEqual(["Phone Person", "Email Person"]);
    expect(chains).toHaveLength(2);
    expect(chains.some((chain) => chain.calls.some((call) => String(call.args[0]).includes("ilike")))).toBe(
      false
    );
    expectScoped(chains);
  });

  it("looks the guest up by email when nothing is linked, in one query", async () => {
    const { db, chains } = scripted([
      { data: [], error: null },
      {
        data: [
          contact({
            customer_e164: "+15550000001",
            display_name: "Ada",
            email: "ada@example.com"
          }),
          // ilike can hand back a wildcard cousin; exact equality drops it.
          contact({
            customer_e164: "+15550000009",
            display_name: "Not Ada",
            email: "adax@example.com"
          }),
          contact({ customer_e164: "+15550000008", display_name: "Blank", email: null })
        ],
        error: null
      }
    ]);
    const [row] = await resolveUpcomingBookingGuests(
      BIZ,
      [
        booking({
          attendee_key: "phone:+17196960714",
          attendee_name: "   ",
          attendee_email: "Ada@Example.com"
        })
      ],
      db as never
    );
    expect(row).toMatchObject({
      guest_label: "Ada",
      contact_href: "/dashboard/customers/%2B15550000001"
    });
    expect(chains).toHaveLength(2);
    expect(chains[1]?.calls).toContainEqual({
      method: "or",
      args: ["email.ilike.ada@example.com"]
    });
    expectScoped(chains);
  });

  it("tries the typed email before the key, and ignores a repeated address", async () => {
    const { db, chains } = scripted([
      { data: [], error: null },
      { data: [], error: null },
      {
        data: [
          contact({
            customer_e164: "+20000000000",
            display_name: "Larger",
            email: "ada@example.com"
          }),
          contact({
            customer_e164: "+10000000000",
            display_name: "Smaller",
            email: "Ada@Example.com"
          })
        ],
        error: null
      }
    ]);
    const rows = await resolveUpcomingBookingGuests(
      BIZ,
      [
        booking({
          id: "phone",
          attendee_key: "phone:+17190000000",
          attendee_email: "ada@example.com"
        }),
        booking({
          id: "same",
          attendee_key: "email:ada@example.com",
          attendee_email: "Ada@Example.com"
        }),
        booking({
          id: "other",
          attendee_key: "email:ada@example.com",
          attendee_email: "nope@example.com",
          attendee_name: "Should Lose"
        })
      ],
      db as never
    );
    expect(rows.map((row) => row.guest_label)).toEqual(["Smaller", "Smaller", "Smaller"]);
    expect(rows.every((row) => row.contact_href === "/dashboard/customers/%2B10000000000")).toBe(true);
    expect(chains).toHaveLength(3);
    expect(chains[2]?.calls).toContainEqual({
      method: "or",
      args: ["email.ilike.ada@example.com,email.ilike.nope@example.com"]
    });
  });

  it("keeps the smaller email match when it arrives first", async () => {
    const { db } = scripted([
      { data: [], error: null },
      {
        data: [
          contact({
            customer_e164: "+10000000000",
            display_name: "Smaller",
            email: "ada@example.com"
          }),
          contact({
            customer_e164: "+20000000000",
            display_name: "Larger",
            email: "ada@example.com"
          })
        ],
        error: null
      }
    ]);
    const [row] = await resolveUpcomingBookingGuests(
      BIZ,
      [booking({ attendee_key: "phone:+17196960714", attendee_email: "ada@example.com" })],
      db as never
    );
    expect(row).toMatchObject({
      guest_label: "Smaller",
      contact_href: "/dashboard/customers/%2B10000000000"
    });
  });

  it("escapes a literal underscore in the email lookup", async () => {
    const { db, chains } = scripted([{ data: [], error: null }]);
    const [row] = await resolveUpcomingBookingGuests(
      BIZ,
      [booking({ attendee_key: "name:pat", attendee_email: "first_last@example.com" })],
      db as never
    );
    // No phone on the key, so the only read is the email column. The guest
    // name still wins the label when that read finds nobody.
    expect(row).toMatchObject({ guest_label: "pat", contact_href: null });
    expect(chains).toHaveLength(1);
    expect(chains[0]?.calls).toContainEqual({
      method: "or",
      args: ["email.ilike.first\\_last@example.com"]
    });
  });

  it("falls through guest name, then email, then phone, and stays plain text", async () => {
    const { db, chains } = scripted([{ data: [], error: null }]);
    const rows = await resolveUpcomingBookingGuests(
      BIZ,
      [
        booking({ id: "named", attendee_key: "phone:+17190000001", attendee_name: "Pat Visitor" }),
        booking({
          id: "email",
          attendee_key: "phone:+17190000002",
          attendee_name: "   ",
          attendee_email: "not-an-email"
        }),
        booking({ id: "phone", attendee_key: "phone:+17190000003" }),
        booking({ id: "keyname", attendee_key: "name:jana doe" }),
        booking({ id: "named-over-key", attendee_key: "name:other", attendee_name: "Jana Doe" }),
        booking({ id: "anon", attendee_key: "anonymous" }),
        booking({ id: "bad-email", attendee_key: "email:not-an-address" }),
        booking({ id: "blank-name", attendee_key: "name:" }),
        booking({ id: "blank-phone", attendee_key: "phone:" }),
        booking({ id: "blank", attendee_key: "" })
      ],
      db as never
    );
    expect(rows.map((row) => [row.id, row.guest_label, row.contact_href])).toEqual([
      ["named", "Pat Visitor", null],
      ["email", "not-an-email", null],
      ["phone", "+17190000003", null],
      ["keyname", "jana doe", null],
      ["named-over-key", "Jana Doe", null],
      ["anon", "anonymous", null],
      ["bad-email", "not-an-address", null],
      ["blank-name", "Guest", null],
      ["blank-phone", "Guest", null],
      ["blank", "Guest", null]
    ]);
    // One phone query for the whole page. Invalid emails are not a second read.
    expect(chains).toHaveLength(1);
  });

  it("shows the address on an email key when no contact exists", async () => {
    const { db, chains } = scripted([
      { data: null, error: null },
      { data: [], error: null }
    ]);
    const [row] = await resolveUpcomingBookingGuests(
      BIZ,
      [booking({ attendee_key: "email:ada@example.com" })],
      db as never
    );
    expect(row).toMatchObject({ guest_label: "ada@example.com", contact_href: null });
    // Null data is an empty contact set. The column lookup still runs.
    expect(chains).toHaveLength(2);
  });

  it("does not query for a name-only page", async () => {
    const { db } = scripted([]);
    const rows = await resolveUpcomingBookingGuests(
      BIZ,
      [
        booking({ id: "name", attendee_key: "name:jana doe" }),
        booking({ id: "anon", attendee_key: "anonymous" })
      ],
      db as never
    );
    expect(rows.map((row) => row.guest_label)).toEqual(["jana doe", "anonymous"]);
    expect(db.from).not.toHaveBeenCalled();
  });

  it("throws when the phone read fails", async () => {
    const { db } = scripted([{ data: null, error: { message: "phone down" } }]);
    await expect(
      resolveUpcomingBookingGuests(BIZ, [booking({ attendee_key: "phone:+17196960714" })], db as never)
    ).rejects.toThrow("upcoming booking guests: phone down");
  });

  it("throws when the email-key read fails", async () => {
    const { db } = scripted([{ data: null, error: { message: "key down" } }]);
    await expect(
      resolveUpcomingBookingGuests(
        BIZ,
        [booking({ attendee_key: "email:ada@example.com" })],
        db as never
      )
    ).rejects.toThrow("upcoming booking guests: key down");
  });

  it("throws when the email-column read fails", async () => {
    const { db } = scripted([
      { data: [], error: null },
      { data: null, error: { message: "email down" } }
    ]);
    await expect(
      resolveUpcomingBookingGuests(
        BIZ,
        [booking({ attendee_key: "phone:+17196960714", attendee_email: "ada@example.com" })],
        db as never
      )
    ).rejects.toThrow("upcoming booking guests: email down");
  });
});

describe("upcoming bookings list contract", () => {
  const manager = readFileSync("src/components/dashboard/BookingPageManager.tsx", "utf8");

  it("renders the guest label as a contact link, and plain text when there is none", () => {
    expect(manager).toContain("guest_label");
    expect(manager).toContain("contact_href");
    expect(manager).toContain("href={b.contact_href}");
    expect(manager).not.toContain('attendee_key.replace(/^(phone|email):/, "")');
    expect(manager).toContain("toLocaleString()");
    expect(manager).toContain("zoomBadge");
    expect(manager).toContain("meetBadge");
  });
});
