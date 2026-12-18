const R = 6371007.181;
const DEG = Math.PI / 180;

/** Fold one aligned crop into first-touched 0.5 degree cells and composite days. */
export function foldPixels({ transform, crop, bbox, scale, nodata, duration, lst, qc, clear }) {
  const positions = new Int32Array(360 * 720);
  const cells = [];
  for (let row = 0; row < crop.height; row += 1) {
    const y = transform[5] + (crop.row + row + 0.5) * transform[4];
    const lat = y / R / DEG;
    const lonDenominator = R * Math.cos(y / R);
    for (let col = 0; col < crop.width; col += 1) {
      const index = row * crop.width + col;
      const x = transform[2] + (crop.col + col + 0.5) * transform[0];
      const lon = x / lonDenominator / DEG;
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90)
        throw new Error('MODIS sinusoidal pixel transform produced an invalid geographic center');
      if (lon < bbox[0] || lon > bbox[2] || lat < bbox[1] || lat > bbox[3]) continue;
      const latIndex = Math.floor((lat + 90) / 0.5);
      const lonIndex = Math.floor((lon + 180) / 0.5);
      if (latIndex < 0 || latIndex >= 360 || lonIndex < 0 || lonIndex >= 720) continue;
      const position = latIndex * 720 + lonIndex;
      let cell = cells[positions[position] - 1];
      if (!cell) {
        cell = { latIndex, lonIndex, sumK: new Float64Array(duration),
          validPixels: new Uint32Array(duration), totalPixels: new Uint32Array(duration) };
        positions[position] = cells.push(cell);
      }
      const raw = Number(lst[index]);
      const quality = Number(qc[index]);
      const clearMask = Number(clear[index]);
      const kelvin = raw * scale;
      const validLST = Number.isFinite(raw) && raw >= 7500 && raw <= 65535 && raw !== nodata;
      const goodQA = Number.isInteger(quality) && quality >= 0 && quality <= 255 && (quality & 0b11) === 0;
      const goodMask = Number.isInteger(clearMask) && clearMask >= 0 && clearMask <= 255;
      for (let day = 0; day < duration; day += 1) {
        cell.totalPixels[day] += 1;
        if (!validLST || !goodQA || !goodMask || (clearMask & (1 << day)) === 0) continue;
        cell.sumK[day] += kelvin;
        cell.validPixels[day] += 1;
      }
    }
  }
  const latIndices = new Uint16Array(cells.length);
  const lonIndices = new Uint16Array(cells.length);
  const sumK = new Float64Array(cells.length * duration);
  const validPixels = new Uint32Array(cells.length * duration);
  const totalPixels = new Uint32Array(cells.length * duration);
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    latIndices[i] = cell.latIndex;
    lonIndices[i] = cell.lonIndex;
    sumK.set(cell.sumK, i * duration);
    validPixels.set(cell.validPixels, i * duration);
    totalPixels.set(cell.totalPixels, i * duration);
  }
  return { latIndices, lonIndices, sumK, validPixels, totalPixels };
}
