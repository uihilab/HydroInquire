# How "read every Nth hour" is decided

Written 2026-09-30, against `feat/enhance-reading`. Every figure below was run,
not remembered.

## The short answer

**Nothing computes it.** There is no optimiser choosing 6. The cadences are
declared in the catalog, and the only decisions the code makes are *which
declared rung to take* and *whether that rung can honestly answer*.

That is worth saying plainly, because the phrasing on the card — "read every
6th hour" — reads like a recommendation the software arrived at. It is not. It
is an offer of a thing that exists.

## Where each number comes from

`lib/source-templates.mjs`, the `era5` entry:

```
family base cadenceHours: 1
  6h       cadenceHours  6 | own store            | kind time
  0p7deg   cadenceHours  6 | own store            | kind space
  1p5deg   cadenceHours  6 | own store            | kind space
  12h      cadenceHours 12 | from 6h x step 2     | kind time
  24h      cadenceHours 24 | from 6h x step 4     | kind time
```

Two different origins, and they are not equally arbitrary.

**6 is not a choice.** It is what Google's ARCO-ERA5 bucket publishes:
`ar/1959-2022-6h-1440x721.zarr`. A listing of that bucket returns exactly two
cadences, 1-hourly and 6-hourly, and nothing between them. If ECMWF had
published a 4-hourly copy the rung would say 4. The number is a fact about
somebody else's archive.

**12 and 24 are a choice, and a shallow one.** No such store exists, so those
rungs are the 6-hourly store read with a stride: `from: '6h'` with `step: 2`
and `step: 4`. The steps were picked because they are the whole multiples of 6
that land on round cadences a person would ask for. 18-hourly (`step: 3`) is
equally buildable and is simply not offered, because nobody asks for it.

**The space rungs are the same story in another dimension.** 0.70° and 1.50°
are the grids the same bucket happens to publish (`512x256` and `240x121`).
They are not a resolution ladder anybody designed.

## How a rung gets chosen

Three ways, in priority order.

**1. The person clicked it.** `variant` arrives in the request body and wins
outright. Somebody looking at the cost card who has just decided is not
second-guessed.

**2. The question said so, in words.** `preParse` (`lib/planner.mjs`) reads a
cadence off the sentence with one regex:

```js
/\b(?:every\s+)?(\d{1,2}|six|twelve|three)(?:st|nd|rd|th)?[-\s]*(?:hours?|hourly|h)\b/
```

It accepts "6th hour", "6-hourly", "every 6 hours", "six-hourly". It rejects
1 (the default, so naming it asks for nothing) and anything above 24. This is
deterministic on purpose — a cadence in words is a fact about the sentence, not
a judgement, and a model asked to infer it would sometimes decide "the 6th
wettest day" wanted six-hourly data. The `hour` in the pattern is what keeps
those apart.

`server.mjs` then looks for a rung whose `cadenceHours` **equals** that number
and which can answer the question:

```js
const rung = variantsFor(p.query.source, p.query)
  .find((v) => v.canAnswer && v.cadenceHours === want);
```

**3. Nothing.** No click, no words, no rung. The full read is costed and the
ladder is offered beside it.

## What makes a rung refuse

`variantsFor` decides, and only two rules currently fire:

- **A pre-aggregated rung cannot serve a reduction it does not hold.** A store
  of monthly means cannot yield a maximum at any price. No such rung exists
  yet; the rule is there so one cannot be added carelessly.
- **A rung of 24 hours or coarser cannot give a daily extreme.** One reading a
  day lands nowhere near the peak. Measured, not assumed — `lib/budget.mjs`
  records 288 real hourly reads over Paris across 12 days of 2020:

  ```
  every 3rd hour   mean -0.10 K   worst -0.31 K    no loss on 6 of 12 days
  every 6th hour   mean -0.58 K   worst -1.56 K    no loss on 2 of 12 days
  00Z only         mean -6.82 K   worst -12.82 K   no loss on 0 of 12 days
  ```

  A rung that cannot answer is shown **disabled with its reason** rather than
  hidden, because "this would be cheaper but answers something else" is
  information somebody making a trade needs.

There is deliberately **no rule about cost**. Whether a rung is worth taking is
the person's call; the code only decides whether it would be honest.

## What is not logic here

Three gaps, all real, all found by running the code on 2026-09-30.

**A cadence nobody offers is read and then silently dropped.**

```
"every 3 hours"    -> parsed    3 -> rung NONE (words dropped, full read)
"ERA5 6th hour"    -> parsed    6 -> rung 6h
"every 12th hour"  -> parsed   12 -> rung 12h
"every 8 hours"    -> parsed    8 -> rung NONE (words dropped, full read)
"every 2 hours"    -> parsed    2 -> rung NONE (words dropped, full read)
```

Ask for every 3rd hour and the sentence is understood, no rung matches
exactly, `find` returns undefined, and the full hourly read is costed with no
mention that the request was ignored. This is the same failure the words-to-rung
feature was built to fix — it was only fixed for cadences that happen to have a
rung. The nearest honest behaviours would be to say so, or to round to the
nearest rung and say that.

**"One reading a day" cannot reach the rung called "one reading a day".** The
regex requires the word *hour*, so that phrase parses to `null`. The rung's own
title is not a phrase that selects it.

**A cadence only ever matches exactly.** `cadenceHours === want`. There is no
"nearest coarser rung" logic, so 8 finds nothing even though 6 exists and is
strictly better than reading everything.

## The other thing, which does compute a number

Adaptive sampling (`lib/pilot.mjs`, `lib/sampleable.mjs`) and fidelity trades
(`lib/fidelity.mjs`) measure different costs of reading less:

| | rung ladder | adaptive sampling | fidelity trades |
|---|---|---|---|
| picks | an hour cadence | a number of days | any axis the geometry allows |
| from | the catalog | a measured sample | the chunk shape, then the model |
| unit | every Nth hour | N days out of the window | whatever the trade names |
| for | any statistic a rung can serve | means only | any op |
| honesty | a measured bias note | a measured confidence interval | a measured phase spread |
| who proposes | nobody; it is declared | nobody; it is arithmetic | the model, and it is checked |

On AORC, one chunk holds 144 consecutive hours. Reading every 6th hour still
fetches the same 768 MB as reading every hour, measured on 2026-10-03 over
Miami-Dade. A ladder of declared cadences cannot know that about a store it
does not describe; the geometry check does.

The pilot reads ~50 scattered whole days, measures spread and autocorrelation,
and answers "±0.5 °C needs 62 of 10,958 days". That *is* computed. It cannot
touch hours: a strided pilot would write partial-day values into the series
store, which was a real defect (`df22816`) found while designing it.

The rung ladder asks *what cheaper copies exist*. Adaptive sampling asks *how
many scattered days a mean needs*. Fidelity trades ask *which reads save bytes
on this store*, then measure a subset's phase spread when the probe fits its
budget. A narrowed window is labelled a different question, without an error
claim.

## NLDAS-3: a source that is one 12.7 GB file a day

NLDAS-3 hourly forcing (`nldas3` in `lib/source-templates.mjs`) is a different
shape from every other source here, and three of its facts decide the code.

**One file per day.** Each file holds 24 hourly steps, about 12.7 GB, filed under
a month folder (`{YYYYMM}/…A{YYYYMMDD}…`). A window of N days is N files read in
order and folded into one accumulator, the GRIB2 and COG shape rather than the
Zarr one. Each file is asked only for its own day (`dateOfUrl` recovers it from
the URL), so a two-day window is never handed whole to a file that holds one.
A trend across files is valid here: every file is read and the fit uses absolute
time, so per-day sums merge exactly. A day that cannot be read is counted in
`filesMissing` with its reason; only when nothing at all was read is it an error.

**The header layout.** Each variable's object header sits just before that
variable's own data: `Tair` at byte 19,156, `Qair` at 1.42 GB, `Rainf` at 8.71 GB.
Only the root group, the coordinates and `Tair` are in the first 16 MB. A reader
that has to find `Rainf` by reading the front of the file does not find it, and
falls back to the whole file. HydroSlice's `openChunkMap` finds the header wherever
it is, over ranges, and returns every chunk's address and size.

**Whole-file reads are refused, not avoided.** `lib/sources/hdf5-store.mjs` hands
the toolkit a fetch that throws on any GET without a Range header, and
`netcdf4-file.mjs` reads only through that store. A future toolkit change that
tried to pull 12.7 GB fails at its first request instead of succeeding slowly.
The store serves those chunks through the Zarr store interface, so the fold,
polygon mask, resampling, derived wind and the cost card are the existing ones.
One detail worth knowing: `openChunkMap` keys its refs by each chunk's first
element on every axis (`"0,0,900"`), not by chunk index; the store translates.

**Measured sizes (2015-01-01, Iowa City box).** Chunks are `[6, 500, 900]`, gzip 4
with shuffle. Compressed, a `Tair` chunk was 5.23 MB on this day and a `Rainf`
day (four time chunks) 25.7 MB; mapping a variable costs about 1 MB over 16 to 19
requests. One hour of `Tair` over the box moved 6.2 MB in 16 requests, a day of
`Rainf` 26.9 MB in 23, and two days of `Tair` 43.3 MB in 38. Chunk sizes vary
with the weather, so the cost card prices the real ref sizes of the first file
and scales them by the number of files, labelled an estimate.
