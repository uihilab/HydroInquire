// Raw missing markers must be checked before scale_factor and add_offset.

/** Zarr's fill_value and CF's two possible missing markers for one array. */
export function rawMissingValues(info) {
  const values = [];
  const add = (value, fromAttrs = false) => {
    if (fromAttrs && Array.isArray(value))
      value = value.length === 1 ? value[0] : null;
    if (typeof value === 'number' && !Number.isNaN(value) && !values.includes(value))
      values.push(value);
  };
  add(info.fillValue);
  add(info.fill_value);
  /* AORC's .zarray says fill_value: null but its CF attrs say -32767.
     Missing this gave Texas July 2020 a 279.74 K mean (2026-11-01). */
  add(info.attrs?._FillValue, true);
  add(info.attrs?.missing_value, true);
  return values;
}
