const axios = require('axios');
const alpaca = require('./alpacaClient');

// Schwab's Market Data API lives under a different base path than the
// Trader API used elsewhere in this app.
const MARKET_DATA_BASE = 'https://api.schwabapi.com/marketdata/v1';

const TIMEFRAMES = ['6M', '3M', '1M', '1W', '1D', '4H', '2H', '1H', '30m', '15m', '5m', '3m', '1m'];

async function schwabMarketGet(pathname, accessToken, params = {}) {
  const resp = await axios.get(`${MARKET_DATA_BASE}${pathname}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    params,
  });
  return resp.data;
}

// Confirmed Schwab price-history parameters (per developer.schwab.com):
// periodType 'day' only supports frequencyType 'minute', with frequency
// 1/5/10/15/30. periodType 'year' supports daily/weekly/monthly. There is
// no native 3-minute, hourly, or multi-month bar — those are built below
// by grouping smaller candles together.
// Alpaca first for INTRADAY candles, because Schwab keeps only about 35
// days of them. That ceiling is why an older trade's smaller timeframes
// come back empty and its timeframe alignment is judged on the daily and
// above alone -- a materially weaker answer than the one a recent trade
// gets, with nothing on screen saying so.
//
// Daily and longer stay with Schwab: it serves years of those already,
// and there is no reason to move something that works.
//
// Falls back to Schwab whenever Alpaca is not set up or cannot answer, so
// nothing here changes for someone without keys.
async function fetchCandles(accessToken, symbol, { periodType, period, frequencyType, frequency, endDate }) {
  // isReady(), not isConfigured() -- see alpacaClient.isReady.
  if (frequencyType === 'minute' && await alpaca.isReady()) {
    const days = Math.max(1, Number(period) || 1);
    const endMs = endDate || Date.now();
    const bars = await alpaca.fetchBars(symbol, {
      minutes: Number(frequency) || 1,
      startMs: endMs - days * 24 * 60 * 60 * 1000,
      endMs,
    });
    // Nothing after the moment asked about: a bar starting later must never
    // answer for it (the provider is asked to stop there; this makes sure).
    const upTo = (bars || []).filter(b => b && b.datetime <= endMs);
    if (upTo.length) return upTo;
  }
  const data = await schwabMarketGet('/pricehistory', accessToken, {
    symbol, periodType, period, frequencyType, frequency, endDate, needExtendedHoursData: false,
  });
  return data?.candles || [];
}

// Groups consecutive candles into one larger synthetic candle — e.g. three
// 1-minute candles become one 3-minute candle (open of the first, close of
// the last); eight 30-minute candles become one 4-hour candle.
// ---------------------------------------------------------------------
// Reading a timeframe's direction at the moment of entry.
//
// Two faults were found here on 2026-08-30 and both are fixed below.
// They are recorded because the numbers they produced were shown to the
// owner as fact for weeks.
//
// FAULT 1 — it used information from AFTER the trade. Direction was read
// as "did this candle close above its own open", using the candle that
// CONTAINS the entry. For the 1-minute candle that is up to a minute of
// hindsight; for the daily it is the whole rest of the day; for the
// monthly it is the rest of the month. Demonstrated: a day that opened at
// 100, was trading at 101.8 when he entered, and closed at 98 was
// reported BEARISH at entry, when at that moment it was plainly bullish.
// That makes alignment look more predictive than it was.
//
// FAULT 2 — the built-up timeframes (3m, 1H, 2H, 4H, 3M, 6M) were made by
// grouping smaller candles by POSITION IN THE LIST, not by the clock. So
// a "4-hour bar" could open on Thursday afternoon and close on Friday
// morning, spanning the overnight gap; and every bar was stamped with its
// LAST sub-candle rather than its first, so the wrong bar was picked.
//
// Both are replaced by one rule, used for all thirteen timeframes:
//     the price at the moment of entry, against the OPEN of the bar that
//     was forming at that moment.
// That is what The Strat actually means by a timeframe being bullish or
// bearish, and it uses nothing he could not have seen at the time.

// The New York calendar date for a moment in time. Timeframe boundaries
// inside a day are anchored to the session, and the session is a New York
// thing -- doing this in UTC puts the boundary in the middle of the
// afternoon.
// Built ONCE. Building an Intl formatter is expensive and allocates
// heavily, and this is called for every candle: doing it inside the
// function meant roughly 23,000 formatters per trade, and measured 476MB
// of memory churn across a batch of twenty-five -- while the memory
// actually being held was 27MB. That gap is what Render was killing the
// server for, because a process never hands that memory back to the
// machine even after it is finished with it.
const EASTERN_DATE = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});
function easternDate(ms) {
  const p = Object.fromEntries(EASTERN_DATE.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

// The candle whose period contains this moment: the last one that started
// at or before it. (A candle's datetime is the START of its period, for
// both Schwab and Alpaca.)
function candleContaining(candles, atMs) {
  return lastCandleBefore(candles, atMs);
}

// The open of the intraday bar of length `minutes` that was forming at
// `atMs`, anchored to that day's first candle -- so a 4-hour bar starts
// when the session starts, never mid-afternoon, and never runs across a
// night. Returns null when the day's data does not reach that far.
// The entry day's candles, worked out ONCE per trade rather than once per
// timeframe. Eight timeframes each re-scanning the whole series was eight
// times the work and eight times the memory for one answer.
// How many minutes into the New York day is this moment? Built on the
// shared formatter, never a fresh one per call.
const EASTERN_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit',
});
function easternMinutesOfDay(ms) {
  const p = Object.fromEntries(EASTERN_CLOCK.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  let hour = Number(p.hour);
  if (hour === 24) hour = 0;
  return hour * 60 + Number(p.minute);
}
// The regular session, in New York minutes. 09:30 to 16:00.
const SESSION_OPEN_MIN = 9 * 60 + 30;
const SESSION_CLOSE_MIN = 16 * 60;

// REGULAR HOURS ONLY, and it must be filtered HERE rather than trusted to
// arrive that way.
//
// Schwab is asked with needExtendedHoursData:false, so its candles start
// at 09:30. Alpaca is asked FIRST for minute data and has no such setting
// -- fetchBars sends only a timeframe and a date range -- so pre-market
// and after-hours bars come back with everything else. Nothing downstream
// filtered them, and this function only ever filtered by DATE.
//
// That mattered because intradayBarOpen below took "the first candle I
// happen to have for this day" as the session start. Measured by running
// these very functions, for an entry at 10:42:
//
//   candles from 09:30  ->  the 1-hour bar opens 10:30   (right)
//   candles from 04:00  ->  the 1-hour bar opens 10:00   (wrong)
//   candles from 06:07  ->  3m, 5m, 15m, 30m AND 1H all wrong
//
// 06:07 is the realistic case: Alpaca returns a bar only where a trade
// happened, and IWM before dawn is thin, so the first bar of the day
// lands on an arbitrary minute. Every intraday timeframe then anchors to
// that arbitrary minute. The direction is read from the bar's OPEN, so a
// wrong bar is a possibly-wrong BULLISH or BEARISH -- and FTFC is four of
// those in a row.
//
// This is the same fault as bars grouped by position in a list, arriving
// by a different door: an anchor taken from whatever the data happened to
// start with, rather than from the clock.
function sessionCandles(candles, atMs) {
  if (!candles || !candles.length) return [];
  const day = easternDate(atMs);
  return candles.filter(c => {
    if (easternDate(c.datetime) !== day) return false;
    const m = easternMinutesOfDay(c.datetime);
    return m >= SESSION_OPEN_MIN && m < SESSION_CLOSE_MIN;
  });
}

// ANCHORED TO THE CLOCK, never to the first candle in hand.
//
// Even with the filter above, taking sameDay[0] would still be wrong on a
// day whose 09:30 bar is missing -- a halt, a late open, or simply no
// trade in that minute. The anchor is 09:30 itself, worked out from the
// moment being asked about, so a missing first bar shifts nothing.
function intradayBarOpen(sameDay, atMs, minutes) {
  if (!sameDay || !sameDay.length) return null;
  const minsIntoDay = easternMinutesOfDay(atMs);
  if (minsIntoDay < SESSION_OPEN_MIN) return null;      // before the session opened
  const sinceOpen = minsIntoDay - SESSION_OPEN_MIN;
  const barStartMin = SESSION_OPEN_MIN + Math.floor(sinceOpen / minutes) * minutes;
  // Back to a real instant on that same day, counted from the START of the
  // fill's minute. minsIntoDay drops the seconds, so subtracting whole
  // minutes from the exact fill instant kept them: a fill at 10:31:30 put
  // the 10:30 bar's start at 10:30:30, the 10:30 candle was skipped and
  // the bar's open was read one minute late. Real fills almost always carry
  // seconds, so every intraday bar was affected; just after a bar boundary
  // the late open equalled the entry price and the timeframe read blank
  // (measured 11 Oct 2026: a 10:31:30 entry lost 3m, 5m, 15m, 30m and 1H).
  const atMinuteMs = atMs - (atMs % 60000);
  const barStartMs = atMinuteMs - (minsIntoDay - barStartMin) * 60000;
  const first = sameDay.find(c => c.datetime >= barStartMs);
  return first ? first.open : null;
}

// The open of the calendar quarter (3) or half-year (6) containing this
// moment, taken from the monthly candles. Grouped by the actual calendar,
// not by counting three along the list.
function monthGroupOpen(monthly, atMs, groupMonths) {
  if (!monthly || !monthly.length) return null;
  const at = new Date(atMs);
  const y = at.getUTCFullYear();
  const startMonth = Math.floor(at.getUTCMonth() / groupMonths) * groupMonths;
  const groupStart = Date.UTC(y, startMonth, 1);
  // The first monthly candle at or after the group's first day, but still
  // inside the group.
  const groupEnd = Date.UTC(y, startMonth + groupMonths, 1);
  const inGroup = monthly.filter(c => c.datetime >= groupStart - 5 * 24 * 3600e3 && c.datetime < groupEnd);
  return inGroup.length ? inGroup[0].open : null;
}

// Bullish if the price at entry was above the forming bar's open, bearish
// if below. Exactly level is left blank rather than guessed, same as
// before.
function directionFrom(barOpen, priceAtEntry) {
  if (barOpen == null || priceAtEntry == null) return undefined;
  if (priceAtEntry > barOpen) return 'bull';
  if (priceAtEntry < barOpen) return 'bear';
  return undefined;
}

// The price at the moment of entry — the one number every timeframe is
// judged against.
//
// Best is a price the caller has already established as the actual trade
// that printed at that second (Alpaca), because that sits INSIDE the
// entry minute and is still something that had happened by then. It is
// only accepted when the caller says it is exact; a reconstructed one
// could be the close of the candle containing the entry, which is the
// very hindsight this whole change exists to remove.
//
// Otherwise: the close of the most recent one-minute candle that had
// FINISHED by the entry. That is real and safe, but at minute resolution
// it lands on the entry minute's own open — so the 1-minute reading comes
// back blank rather than pretending to know. Blank breaks a run, which is
// the conservative way to be wrong.
function priceAtEntryFrom(oneMin, atMs, exactPrice, daily) {
  if (exactPrice != null && Number.isFinite(exactPrice)) return exactPrice;
  const finished = (oneMin || []).filter(c => c.datetime + 60000 <= atMs);
  if (finished.length) return finished[finished.length - 1].close;
  const finishedDay = (daily || []).filter(c => c.datetime < atMs);
  return finishedDay.length ? finishedDay[finishedDay.length - 1].close : null;
}

// The core rule: bullish if trading above that candle's own open, bearish
// if below. Flat (open === close) is left blank rather than guessed either way.
function bullBear(candle) {
  if (!candle) return undefined;
  if (candle.close > candle.open) return 'bull';
  if (candle.close < candle.open) return 'bear';
  return undefined;
}

function lastCandleBefore(candles, beforeMs) {
  const eligible = candles.filter(c => c.datetime <= beforeMs);
  return eligible.length ? eligible[eligible.length - 1] : null;
}

// Schwab's option transaction data never includes what the underlying
// stock itself was trading at — only the option's own price. This looks
// up the underlying's actual price at a specific moment (a trade's entry
// or exit).
//
// Schwab's price-history API only retains 1-minute candles for roughly
// 30-35 days — trades older than that will always come back empty at
// 1-minute resolution, that's a hard ceiling on Schwab's side, not a bug
// here. Rather than jumping straight from 1-minute to a daily candle (which
// gives every trade on the same day the exact same price and looks
// obviously wrong), this cascades through progressively coarser intraday
// bars first — 5-minute, then 30-minute — since Schwab retains those
// longer than raw 1-minute data. Daily is the last resort, only used once
// the trade is old enough that even 30-minute history is gone.
async function tryIntradayLookup(accessToken, ticker, timestampMs, frequency) {
  try {
    const candles = await fetchCandles(accessToken, ticker, {
      periodType: 'day', period: 10, frequencyType: 'minute', frequency, endDate: timestampMs,
    }).catch(() => []);
    const candle = lastCandleBefore(candles, timestampMs);
    return candle ? candle.close : null;
  } catch (err) {
    console.log(`Underlying price lookup (${frequency}m) failed for ${ticker}:`, err.message);
    return null;
  }
}
async function getUnderlyingPriceAt(accessToken, ticker, timestampMs) {
  for (const frequency of [1, 5, 30]) {
    const price = await tryIntradayLookup(accessToken, ticker, timestampMs, frequency);
    if (price != null) return price;
  }
  try {
    const daily = await fetchCandles(accessToken, ticker, {
      periodType: 'year', period: 2, frequencyType: 'daily', frequency: 1, endDate: timestampMs,
    }).catch(() => []);
    const candle = lastCandleBefore(daily, timestampMs);
    return candle ? candle.close : null;
  } catch (err) {
    console.log(`Underlying price lookup (daily) failed for ${ticker}:`, err.message);
    return null;
  }
}

// Full Time Frame Continuity rule: walk the timeframes in order (from the
// TIMEFRAMES list above — 6M down to 1m) and find the longest run of
// CONSECUTIVE timeframes that are all the same direction (all bull or all
// bear). The run can start at ANY timeframe in the sequence, not just the
// largest — e.g. 1M/1W/1D/4H bullish in a row confirms FTFC just as much
// as 30m/15m/5m/3m would. FTFC is confirmed when that longest run is 4 or
// more. A blank/missing timeframe breaks a run, same as a mismatched
// color would. timeframesInRun records exactly which timeframes formed
// the confirmed run (largest to smallest), which tells you how long the
// setup suggests holding — e.g. a run anchored on 1D/4H implies a longer
// hold than one anchored on 5m/3m.
function computeFtfcConfirmation(perTimeframe) {
  const sequence = TIMEFRAMES.map(tf => perTimeframe[tf]);
  let bestRun = 0, bestDirection = null, bestStartIdx = -1, bestEndIdx = -1;
  let currentRun = 0, currentDirection = null, currentStartIdx = -1;
  sequence.forEach((value, idx) => {
    if (value && value === currentDirection) {
      currentRun++;
    } else {
      currentRun = value ? 1 : 0;
      currentDirection = value || null;
      currentStartIdx = idx;
    }
    if (currentRun > bestRun) {
      bestRun = currentRun;
      bestDirection = currentDirection;
      bestStartIdx = currentStartIdx;
      bestEndIdx = idx;
    }
  });
  const timeframesInRun = bestRun >= 4 ? TIMEFRAMES.slice(bestStartIdx, bestEndIdx + 1) : [];
  return {
    confirmed: bestRun >= 4,
    runLength: bestRun,
    direction: bestRun >= 4 ? bestDirection : null,
    timeframesInRun,
  };
}

// Figures out bull/bear for every timeframe we can, for one ticker at one
// trade's entry time. A timeframe is left undefined (blank) if Schwab has
// no data that far back to check — most common for 1-minute-based
// timeframes on older trades, since Schwab doesn't retain minute data forever.
// exactPriceAtEntry: only pass a price KNOWN to be a real print at or
// before the fill (Alpaca). Anything reconstructed must be left null.
async function getFtfcForTrade(accessToken, ticker, entryTimestampMs, exactPriceAtEntry = null) {
  const result = {};
  let oneMin = [], daily = [], weekly = [], monthly = [];

  // ONE minute-series, covering TWO days.
  //
  // This used to fetch four separate series (1, 5, 15 and 30 minute) each
  // covering TEN days. Measured on a real rebuild of his journal that put
  // the server at 589MB inside the first twenty-five trades, on an
  // allowance of a fraction of that -- which is what Render's "exceeded
  // its memory limit" alerts were.
  //
  // None of it was needed. Every intraday bar is now anchored to the
  // start of that day's session, so the open of a 5, 15, 30, 60, 120 or
  // 240-minute bar is just the open of the first ONE-minute candle inside
  // it. One series answers all eight intraday timeframes, and two days is
  // enough to be sure the entry day's session start is in there even for
  // an early entry. About twenty times less data for the same answer.
  try {
    oneMin = await fetchCandles(accessToken, ticker, {
      periodType: 'day', period: 2, frequencyType: 'minute', frequency: 1, endDate: entryTimestampMs,
    }).catch(() => []);
  } catch (err) {
    console.log('FTFC minute-data fetch failed (trade may be too old for Schwab\'s minute-data retention):', err.message);
  }

  // Day, week and month. Each failure is KEPT, with Schwab's own words, and
  // goes back on the reading (higherWhy) -- it used to be caught and thrown
  // away, so 41 of his trades came back from a re-measure with 1D, 1W, 1M,
  // 3M and 6M blank and nothing anywhere said why (seen 30 Nov 2026).
  const higherWhy = {};
  const schwabSeries = async (name, params) => {
    try {
      const c = await fetchCandles(accessToken, ticker, Object.assign({ endDate: entryTimestampMs }, params));
      if (!c || !c.length) higherWhy[name] = 'Schwab answered with no candles';
      return c || [];
    } catch (err) {
      const st = err && err.response && err.response.status;
      higherWhy[name] = `Schwab refused${st ? ' (' + st + ')' : ''}: ${String((err && err.message) || err).slice(0, 120)}`;
      return [];
    }
  };
  daily = await schwabSeries('daily', { periodType: 'year', period: 2, frequencyType: 'daily', frequency: 1 });
  weekly = await schwabSeries('weekly', { periodType: 'year', period: 5, frequencyType: 'weekly', frequency: 1 });
  monthly = await schwabSeries('monthly', { periodType: 'year', period: 20, frequencyType: 'monthly', frequency: 1 });
  let higherFrom = daily.length && weekly.length && monthly.length ? 'schwab' : null;
  // When Schwab gives none of one, the provider's own DAILY bars (Alpaca,
  // the free plan the app already uses) answer it: a week's or a month's
  // OPEN is the open of its first trading day, and only the open is used.
  if (!higherFrom) {
    const fromAlpaca = await alpacaHigherSeries(ticker, entryTimestampMs);
    if (fromAlpaca.daily) {
      if (!daily.length) daily = fromAlpaca.daily;
      if (!weekly.length) weekly = fromAlpaca.weekly;
      if (!monthly.length) monthly = fromAlpaca.monthly;
      higherFrom = 'alpaca daily bars where Schwab gave none';
    } else {
      higherWhy.alpaca = fromAlpaca.why;
      higherFrom = 'none';
    }
  }

  // The one price every timeframe is judged against — the last price he
  // could actually have seen when he entered.
  const price = priceAtEntryFrom(oneMin, entryTimestampMs, exactPriceAtEntry, daily);

  // Intraday bars, each anchored to the start of that day's session so a
  // bar never runs across a night and never starts mid-afternoon. Built
  // from the finest data available for that length.
  const sameDay = sessionCandles(oneMin, entryTimestampMs);
  const openOf = (mins) => intradayBarOpen(sameDay, entryTimestampMs, mins);
  result['1m']  = directionFrom(openOf(1), price);
  result['3m']  = directionFrom(openOf(3), price);
  result['5m']  = directionFrom(openOf(5), price);
  result['15m'] = directionFrom(openOf(15), price);
  result['30m'] = directionFrom(openOf(30), price);
  result['1H']  = directionFrom(openOf(60), price);
  result['2H']  = directionFrom(openOf(120), price);
  result['4H']  = directionFrom(openOf(240), price);

  // Day, week and month come with their own correct boundaries from the
  // data provider, so the bar containing the entry is taken straight from
  // the series and only its OPEN is used.
  const openOfContaining = (series) => {
    const c = candleContaining(series, entryTimestampMs);
    return c ? c.open : null;
  };
  result['1D'] = directionFrom(openOfContaining(daily), price);
  result['1W'] = directionFrom(openOfContaining(weekly), price);
  result['1M'] = directionFrom(openOfContaining(monthly), price);
  result['3M'] = directionFrom(monthGroupOpen(monthly, entryTimestampMs, 3), price);
  result['6M'] = directionFrom(monthGroupOpen(monthly, entryTimestampMs, 6), price);

  return { timeframes: result, priceAtEntry: price, higherFrom, higherWhy, ...computeFtfcConfirmation(result) };
}

// Day, week and month series built from the provider's own daily bars,
// grouped by the New York calendar: each week's and month's candle carries
// the open of its first trading day. Covers from the start of the previous
// year, enough for the half-year (6M) bar. Answers with a reason, never a
// bare nothing.
const NY_PARTS = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' });
async function alpacaHigherSeries(ticker, entryMs) {
  try {
    if (!(await alpaca.isReady())) return { why: 'Alpaca is not connected' };
    const startMs = Date.UTC(new Date(entryMs).getUTCFullYear() - 1, 0, 1);
    const bars = await alpaca.fetchBars(ticker, { daily: true, startMs, endMs: entryMs });
    if (!bars || !bars.length) return { why: 'Alpaca answered with no daily bars' };
    const daily = bars.filter(b => b.datetime <= entryMs).sort((a, b) => a.datetime - b.datetime);
    const group = keyOf => {
      const out = [], seen = new Map();
      for (const b of daily) {
        const k = keyOf(b.datetime);
        if (!seen.has(k)) { const c = { datetime: b.datetime, open: b.open }; seen.set(k, c); out.push(c); }
      }
      return out;
    };
    const parts = ms => Object.fromEntries(NY_PARTS.formatToParts(new Date(ms)).map(p => [p.type, p.value]));
    const DOW = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
    const weekKey = ms => { const p = parts(ms); const d = Date.UTC(+p.year, +p.month - 1, +p.day) - DOW[p.weekday] * 86400000; return d; };
    const monthKey = ms => { const p = parts(ms); return p.year + '-' + p.month; };
    return { daily, weekly: group(weekKey), monthly: group(monthKey) };
  } catch (err) {
    return { why: 'Alpaca refused: ' + String((err && err.message) || err).slice(0, 120) };
  }
}

module.exports = { getFtfcForTrade, getUnderlyingPriceAt, fetchCandles, TIMEFRAMES, alpacaHigherSeries };
