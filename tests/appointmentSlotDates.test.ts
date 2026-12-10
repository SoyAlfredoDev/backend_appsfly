import { afterEach, expect, it, vi } from "vitest";
import {
  assertSlotIsBookable,
  listAvailableSlots,
} from "../services/appointment/appointmentSlotService.js";

const timezone = "America/Santiago";
const prisma = { appointment: { findMany: vi.fn().mockResolvedValue([]) } };

afterEach(() => vi.useRealTimers());

it("validates an available evening appointment at midnight UTC", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-09T15:00:00Z"));
  const startsAt = "2026-12-10T00:00:00.000Z";
  const settings = {
    weeklyAvailability: [{ dayOfWeek: 3, startTime: "20:30", endTime: "22:00" }],
    slotDurationMinutes: 30,
  };
  expect(await assertSlotIsBookable({ prisma, settings, timezone, startsAt })).toMatchObject({
    startsAt: new Date(startsAt),
    endsAt: new Date("2026-12-10T00:30:00Z"),
  });
});

it("does not offer appointment times skipped at a daylight-saving transition", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2025-09-06T15:00:00Z"));
  const day = "2025-09-07";
  const settings = {
    weeklyAvailability: [{ dayOfWeek: 0, startTime: "00:00", endTime: "02:00" }],
    slotDurationMinutes: 30,
  };
  const slots = await listAvailableSlots({
    prisma,
    settings,
    timezone,
    fromKey: day,
    toKey: day,
    excludeAppointmentId: null,
  });
  expect(slots.map((slot: { label: string }) => slot.label)).toEqual(["01:00", "01:30"]);
});
