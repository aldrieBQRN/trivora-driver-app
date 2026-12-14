import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Which home-screen reminder is showing, and whether this login's driver closed it. Every login
 * moves to the next reminder and opens it again, so closing it on one account never hides it on
 * the next. Reopening the app without a login keeps the same reminder, closed if it was closed.
 */
interface LoginGuide {
  index: number;
  closed: boolean;
}

const KEY = '@trivora_login_guide';

const save = (guide: LoginGuide): LoginGuide => {
  AsyncStorage.setItem(KEY, JSON.stringify(guide)).catch(() => {});
  return guide;
};

// Changes are chained on this promise, so the card never reads the previous login's state.
let current: Promise<LoginGuide> = AsyncStorage.getItem(KEY)
  .then((v) => (v ? JSON.parse(v) : null) ?? { index: 0, closed: false })
  .catch(() => ({ index: 0, closed: false }));

export const readLoginGuide = () => current;

export const nextLoginGuide = () => {
  current = current.then((g) => save({ index: g.index + 1, closed: false }));
};

export const closeLoginGuide = () => {
  current = current.then((g) => save({ ...g, closed: true }));
};
