/**
 * Daily reminders on the Driver App home screen: road safety and driving rules, built in, in
 * English like the rest of the app. One reminder per day, the same for every driver that day,
 * rotating through the list. On the unit's coding day and the day before, a short coding notice
 * is added below the reminder.
 */
export interface DriverTip {
  title: string;
  body: string;
}

const SAFE = 'Drive safe';
const RULES = 'Follow road rules';
const PASSENGERS = 'Take care of your passengers';
const VEHICLE = 'Check your tricycle';

export const DRIVER_TIPS: DriverTip[] = [
  { title: SAFE, body: "Stay alert on the road. Your passengers' safety and your own come first." },
  { title: RULES, body: 'Stop at red lights and stop signs, even when the road looks clear.' },
  { title: PASSENGERS, body: "Don't overload. Carry only as many passengers as your tricycle can safely take." },
  { title: SAFE, body: "Don't use your phone while driving. Stop at the side of the road before accepting a booking." },
  { title: VEHICLE, body: 'Before your first trip, check your brakes, lights, horn and tires.' },
  { title: RULES, body: 'Give way to pedestrians at crossings, and slow down near schools and churches.' },
  { title: PASSENGERS, body: 'Charge the fare set by the TMO. Passengers see the same fare in their app.' },
  { title: SAFE, body: "Don't drive when tired or sleepy. Rest before your next trip." },
  { title: RULES, body: 'Use your signal lights or hand signals before turning or stopping.' },
  { title: SAFE, body: 'Never drink alcohol before or while driving.' },
  { title: RULES, body: 'Pick up and drop off passengers only where it is safe and allowed, never in the middle of the road.' },
  { title: VEHICLE, body: 'Keep your lights working and turn them on from dusk until morning.' },
  { title: PASSENGERS, body: 'Be courteous to passengers. Help seniors, children and passengers with heavy bags.' },
  { title: SAFE, body: 'When it rains, slow down and keep a safe distance from the vehicle ahead.' },
  { title: RULES, body: 'Follow traffic signs and the instructions of TMO enforcers.' },
  { title: SAFE, body: 'Avoid sudden turns and overtaking. Arriving late is better than an accident.' },
  { title: RULES, body: 'Bring your license, and keep your franchise sticker visible on every trip.' },
  { title: PASSENGERS, body: 'Make sure passengers are seated before you move, and stop fully before they get off.' },
  { title: SAFE, body: 'Keep to a safe speed in town, especially in crowded streets and markets.' },
  { title: VEHICLE, body: 'Keep your tricycle clean and in good condition for a safe, comfortable ride.' },
  { title: RULES, body: "Don't block intersections or park where it blocks traffic while waiting for passengers." },
  { title: PASSENGERS, body: 'Give the correct change and confirm the payment in the app after the trip.' },
  { title: SAFE, body: "Don't smoke while driving or while carrying passengers." },
  { title: SAFE, body: "Keep your phone charged so GPS stays on while you're Online." },
];

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface CodingNotice {
  kind: 'today' | 'tomorrow';
  text: string;
}

export interface DailyGuide {
  tip: DriverTip;
  coding: CodingNotice | null;
}

/** Local date as YYYY-MM-DD: the key a dismissed card is remembered under for the rest of the day. */
export function todayKey(now: Date = new Date()): string {
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${m}-${d}`;
}

/**
 * Today's reminder for this driver. `restrictedDays` are the unit's coding days (day names, from
 * the server's coding status); `restrictedToday` is the server's own verdict for today.
 */
export function dailyGuideFor(restrictedDays: string[] | undefined, restrictedToday: boolean, now: Date = new Date()): DailyGuide {
  // Same reminder for every driver on a given day, a different one the next day.
  const startOfYear = new Date(now.getFullYear(), 0, 0);
  const dayOfYear = Math.floor((now.getTime() - startOfYear.getTime()) / 86400000);
  const tip = DRIVER_TIPS[dayOfYear % DRIVER_TIPS.length];

  const days = restrictedDays ?? [];
  const today = DAYS[now.getDay()];
  const tomorrow = DAYS[(now.getDay() + 1) % 7];

  let coding: CodingNotice | null = null;
  if (restrictedToday || days.includes(today)) {
    coding = { kind: 'today', text: `Today (${today}) is your coding day. Don't operate today.` };
  } else if (days.includes(tomorrow)) {
    coding = { kind: 'tomorrow', text: `Tomorrow (${tomorrow}) is your coding day. Plan your trips ahead.` };
  }

  return { tip, coding };
}
