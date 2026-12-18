import './env.mjs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeChunkBytes } from 'hydroslice';

const BASE = 'https://cmip6-pds.s3.amazonaws.com';
const CATALOG = `${BASE}/pangeo-cmip6.csv`;
const MONTH = 30 * 86400_000;
const DAYS = [31,28,31,30,31,30,31,31,30,31,30,31];
const urlOf = (store) => store.replace(/^s3:\/\/cmip6-pds\//, `${BASE}/`).replace(/\/$/, '');

function csvRows(text) {
  const rows = []; let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { if (quoted && text[i+1] === '"') { field += '"'; i++; } else quoted = !quoted; }
    else if (c === ',' && !quoted) { row.push(field); field = ''; }
    else if ((c === '\n' || c === '\r') && !quoted) {
      if (c === '\r' && text[i+1] === '\n') i++;
      row.push(field); if (row.some(Boolean)) rows.push(row); row = []; field = '';
    } else field += c;
  }
  row.push(field); if (row.some(Boolean)) rows.push(row);
  return rows;
}
const memberParts = (s) => /^r(\d+)i(\d+)p(\d+)f(\d+)$/.exec(s)?.slice(1).map(Number) ?? [Infinity];
function preferred(a, b) {
  const ap = memberParts(a.member), bp = memberParts(b.member);
  for (let i = 0; i < 4; i++) if (ap[i] !== bp[i]) return ap[i] - bp[i];
  if (a.grid !== b.grid) return a.grid === 'gn' ? -1 : b.grid === 'gn' ? 1 : a.grid.localeCompare(b.grid);
  return b.version.localeCompare(a.version, undefined, {numeric:true});
}
export function parseCatalog(text, {experiment='historical', table='Amon', variable='tas'}={}) {
  const [header, ...rows] = csvRows(text);
  if (!header) return [];
  const ix = Object.fromEntries(header.map((h,i) => [h.trim(),i]));
  const byModel = new Map();
  for (const row of rows) {
    if (row[ix.experiment_id] !== experiment || row[ix.table_id] !== table || row[ix.variable_id] !== variable) continue;
    const entry = {model:row[ix.source_id],member:row[ix.member_id],grid:row[ix.grid_label],
      version:row[ix.version],zstore:row[ix.zstore]};
    if (!entry.model || !entry.zstore) continue;
    const old = byModel.get(entry.model);
    if (!old || preferred(entry,old) < 0) byModel.set(entry.model,entry);
  }
  return [...byModel.values()].sort((a,b) => a.model.localeCompare(b.model));
}
export async function catalog({fetchImpl=globalThis.fetch,cacheDir=process.env.HYDROINQUIRE_CACHE_DIR || 'cache',now=Date.now()}={}) {
  const path = join(cacheDir,'cmip6','pangeo-cmip6.csv');
  let text, bytes = 0;
  try { if (now - (await stat(path)).mtimeMs < MONTH) text = await readFile(path,'utf8'); } catch { /* Fetch below. */ }
  if (!text) {
    const response = await fetchImpl(CATALOG);
    if (!response.ok) throw new Error(`CMIP6 catalog: HTTP ${response.status}`);
    text = await response.text(); bytes = Buffer.byteLength(text);
    await mkdir(join(cacheDir,'cmip6'),{recursive:true}); await writeFile(path,text);
  }
  return {entries:parseCatalog(text),bytes};
}
function leap(year) { return year%4===0 && (year%100!==0 || year%400===0); }
function dayNumber(y,m,d) {
  const prior = y-1;
  let n = 365*prior + Math.floor(prior/4)-Math.floor(prior/100)+Math.floor(prior/400);
  for (let i=1;i<m;i++) n += DAYS[i-1] + (i===2 && leap(y) ? 1 : 0);
  return n+d-1;
}
export function decodeCmipTime(values, units, calendar='standard') {
  const m = /^(days|hours) since (\d{4})-(\d\d?)-(\d\d?)(?:[ T](\d\d?):(\d\d?)(?::(\d\d?(?:\.\d+)?))?)?/.exec(units);
  if (!m) throw new Error(`Unsupported CMIP6 time units: ${units}`);
  const [,scale,ys,ms,ds,hs='0',mins='0',secs='0'] = m;
  const epochYear=+ys, epochMonth=+ms, epochDay=+ds;
  const fixed = calendar==='noleap'||calendar==='365_day'||calendar==='360_day';
  if (!fixed && !['gregorian','standard','proleptic_gregorian','julian'].includes(calendar))
    throw new Error(`Unsupported CMIP6 calendar: ${calendar}`);
  const yearDays = calendar==='360_day'?360:365;
  const fixedDay = (y,mo,d) => (y-1)*yearDays + (calendar==='360_day'?(mo-1)*30:DAYS.slice(0,mo-1).reduce((a,b)=>a+b,0)) + d-1;
  const origin = fixed ? fixedDay(epochYear,epochMonth,epochDay) : dayNumber(epochYear,epochMonth,epochDay);
  const fraction = (+hs*3600 + +mins*60 + +secs)/86400;
  return Array.from(values, (value) => {
    const day = Math.floor(origin + fraction + Number(value)/(scale==='hours'?24:1));
    if (fixed) {
      const year = Math.floor(day/yearDays)+1; let within=day-(year-1)*yearDays, month=1;
      while (month<12 && within >= (calendar==='360_day'?30:DAYS[month-1])) {
        within -= calendar==='360_day'?30:DAYS[month-1]; month++;
      }
      return {year,month};
    }
    // Julian differs by at most 13 days here; mid-month stamps permit Gregorian assignment.
    let lo=1,hi=Math.max(2,Math.floor(day/365)+2);
    while (lo<hi) { const mid=Math.floor((lo+hi+1)/2); if (dayNumber(mid,1,1)<=day) lo=mid; else hi=mid-1; }
    let month=1; while (month<12 && dayNumber(lo,month+1,1)<=day) month++;
    return {year:lo,month};
  });
}
export function globalMean(values, shape, latWeights) {
  const [times,lats,lons] = shape.length===3?shape:[shape[0],shape[1],1];
  const out = new Float64Array(times);
  for(let t=0;t<times;t++) {
    let sum=0,weight=0;
    for(let j=0;j<lats;j++) for(let k=0;k<lons;k++) {
      const v=Number(values[(t*lats+j)*lons+k]),w=latWeights[j];
      if (Number.isFinite(v)&&v<1e19&&Number.isFinite(w)&&w>0) {sum+=v*w;weight+=w;}
    }
    out[t]=weight?sum/weight:NaN;
  }
  return out;
}
export function annualMeans(monthly) {
  const years=new Map();
  for(const p of monthly) {
    if(!Number.isFinite(p.value)) continue;
    const months=years.get(p.year)??new Map(); months.set(p.month,p.value); years.set(p.year,months);
  }
  return [...years].filter(([,months])=>months.size===12).map(([year,months])=>({year,value:[...months.values()].reduce((a,b)=>a+b,0)/12})).sort((a,b)=>a.year-b.year);
}
export async function runCost(entries,{fetchImpl=globalThis.fetch}={}) {
  const perModel=[];
  for(const entry of entries) {
    const prefix = new URL(urlOf(entry.zstore)).pathname.slice(1)+'/tas/';
    let token='', bytes=0, chunks=0;
    do {
      const url = `${BASE}/?list-type=2&prefix=${encodeURIComponent(prefix)}`+(token?`&continuation-token=${encodeURIComponent(token)}`:'');
      const response=await fetchImpl(url); if(!response.ok) throw new Error(`CMIP6 listing ${entry.model}: HTTP ${response.status}`);
      const xml=await response.text();
      for(const match of xml.matchAll(/<Size>(\d+)<\/Size>/g)) { bytes+=Number(match[1]); chunks++; }
      token=/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1]??'';
    } while(token);
    perModel.push({model:entry.model,bytes,chunks});
  }
  return {models:entries.length,bytes:perModel.reduce((s,p)=>s+p.bytes,0),perModel};
}
function type(dtype) {
  const match=/^[<>|]([fiub])(\d+)$/.exec(dtype);
  if(!match) throw new Error(`Unsupported CMIP6 dtype ${dtype}`);
  const bytes=+match[2],kind=match[1];
  const TA=kind==='f'?(bytes===4?Float32Array:Float64Array):kind==='i'?(bytes===8?BigInt64Array:bytes===4?Int32Array:Int16Array):kind==='u'?(bytes===8?BigUint64Array:bytes===4?Uint32Array:Uint16Array):Uint8Array;
  return {TA,bytes,littleEndian:dtype[0]!=='>'};
}
/* Models known unusable before any byte is fetched, so a quick look never
   spends one of its slots on them and the card lists them up front.
   E3SM-1-1-ECA (historical r1i1p1f1 Amon tas, gr, v20200623 on cmip6-pds): its
   2000-01 and 2007-01 fields are all 0.0 K. Found by the read-time plausibility
   check on the full 64-model run, 2026-11-02 -- the only such model among all
   64. The archive is frozen, so this does not go stale; the read-time check
   still catches any new case, and an entry here only saves reading it. */
export const UNREADABLE=new Map([
  ['E3SM-1-1-ECA', "the archive's 2000-01 and 2007-01 fields read 0 K (impossible); not used"],
]);

/**
 * Area of a spherical polygon on the unit sphere, in steradians, from its
 * vertices in degrees. Fan-triangulated from vertex 0; each triangle by the
 * Van Oosterom-Strackee formula, exact for great-circle edges -- which is what
 * an ICON triangle is. Used to weight unstructured cells (ICON-ESM-LR, probed
 * 2026-11-02: 20,480 triangles with vertices_latitude/vertices_longitude [n, 3]).
 */
export function sphericalPolygonArea(latsDeg, lonsDeg) {
  const v = latsDeg.map((la, i) => {
    const phi = la * Math.PI / 180, lam = lonsDeg[i] * Math.PI / 180;
    return [Math.cos(phi) * Math.cos(lam), Math.cos(phi) * Math.sin(lam), Math.sin(phi)];
  });
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  let area = 0;
  for (let i = 1; i + 1 < v.length; i++) {
    const a = v[0], b = v[i], c = v[i + 1];
    const triple = a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
    area += Math.abs(2 * Math.atan2(triple, 1 + dot(a, b) + dot(b, c) + dot(c, a)));
  }
  return area;
}
/** Plausible global-mean near-surface air temperature, kelvin. */
const PLAUSIBLE_K=[200,330];
async function readChunk(base,name,index,meta,fetchImpl) {
  const a=meta[`${name}/.zarray`];
  if(!a) throw new Error(`CMIP6 ${name} metadata missing`);
  const response=await fetchImpl(`${base}/${name}/${index}`);
  if(!response.ok) throw new Error(`CMIP6 ${name}/${index}: HTTP ${response.status}`);
  return decodeChunkBytes(new Uint8Array(await response.arrayBuffer()),
    {filters:{compressor:a.compressor??null,filters:a.filters??null},dtype:type(a.dtype)});
}
function inclusion(annual,years,baseline) {
  const have=new Set(annual.map((p)=>p.year));
  const last=annual.at(-1)?.year,first=annual[0]?.year;
  for(let y=baseline[1];y<=years[1];y++) if(!have.has(y))
    /* A gap inside the record is not a short record: say which. */
    return first!=null&&first<=y&&last>=y
      ? `missing ${y} inside its ${first}–${last} record`
      : `covers ${first??'no years'}–${last??'no years'} only; missing ${y}`;
  let count=0;for(let y=baseline[0];y<=baseline[1];y++) count+=Number(have.has(y));
  if(count/ (baseline[1]-baseline[0]+1)<.9) return `only ${count} baseline years from ${baseline[0]}–${baseline[1]}`;
  return null;
}
export async function readRun(entry,{years=[1850,2014],baseline=[1850,1900],fetchImpl=globalThis.fetch,onProgress}={}) {
  if(UNREADABLE.has(entry.model)) return {model:entry.model,excluded:UNREADABLE.get(entry.model)};
  try {
    const base=urlOf(entry.zstore),response=await fetchImpl(`${base}/.zmetadata`);
    if(!response.ok) throw new Error(`metadata HTTP ${response.status}`);
    const meta=(await response.json()).metadata;
    const tas=meta['tas/.zarray'],dims=meta['tas/.zattrs']?._ARRAY_DIMENSIONS;
    /* Two spatial dims named either way: MCM-UA-1-0 says latitude/longitude
       where nearly every other model says lat/lon (probed 2026-11-02). One
       spatial dim is an unstructured grid (ICON-ESM-LR). */
    if(!tas||!dims||dims[0]!=='time')
      return {model:entry.model,excluded:'no time-first tas array; not read in this version'};
    const unstructured=dims.length===2;
    if(unstructured&&!(meta['vertices_latitude/.zarray']&&meta['vertices_longitude/.zarray']))
      return {model:entry.model,excluded:'unstructured grid without cell vertices; not read in this version'};
    if(!unstructured&&(dims.length!==3||!['lat','latitude'].includes(dims[1])||!['lon','longitude'].includes(dims[2])))
      return {model:entry.model,excluded:`unexpected dimensions ${dims.join(', ')}; not read in this version`};
    const timeMeta=meta['time/.zarray'],time=[];
    for(let i=0;i<timeMeta.shape[0];i+=timeMeta.chunks[0]) time.push(...await readChunk(base,'time',i/timeMeta.chunks[0],meta,fetchImpl));
    const stamps=decodeCmipTime(time,meta['time/.zattrs'].units,meta['time/.zattrs'].calendar);
    /* One weight per (row, column). A regular grid weights by row (latitude);
       an unstructured grid is one row of cells, each weighted by its own
       spherical area. */
    let weightAt,rows,cols,crow,ccol,key;
    if(unstructured) {
      const readAll=async(name)=>{const m=meta[`${name}/.zarray`],out=[];
        for(let i=0;i<m.shape[0];i+=m.chunks[0]) out.push(...await readChunk(base,name,m.shape.length===2?`${i/m.chunks[0]}.0`:i/m.chunks[0],meta,fetchImpl));
        return out;};
      const vlat=(await readAll('vertices_latitude')).map(Number),vlon=(await readAll('vertices_longitude')).map(Number);
      const nv=meta['vertices_latitude/.zarray'].shape[1],n=tas.shape[1];
      const cellArea=Float64Array.from({length:n},(_,c)=>sphericalPolygonArea(vlat.slice(c*nv,c*nv+nv),vlon.slice(c*nv,c*nv+nv)));
      rows=1;cols=n;crow=1;ccol=tas.chunks[1];
      weightAt=(_r,c)=>cellArea[c];key=(ti,_j,k)=>`${ti}.${k}`;
    } else {
    const latName=dims[1];
    const latMeta=meta[`${latName}/.zarray`],lat=[];
    for(let i=0;i<latMeta.shape[0];i+=latMeta.chunks[0])
      lat.push(...await readChunk(base,latName,i/latMeta.chunks[0],meta,fetchImpl));
    const boundsName=meta[`${latName}/.zattrs`]?.bounds;
    let weights;
    if(boundsName&&meta[`${boundsName}/.zarray`]) {
      const boundsMeta=meta[`${boundsName}/.zarray`],bounds=[];
      for(let i=0;i<boundsMeta.shape[0];i+=boundsMeta.chunks[0])
        bounds.push(...await readChunk(base,boundsName,`${i/boundsMeta.chunks[0]}.0`,meta,fetchImpl));
      weights=Array.from(lat,(_,i)=>Math.abs(Math.sin(Number(bounds[2*i+1])*Math.PI/180)-Math.sin(Number(bounds[2*i])*Math.PI/180)));
    } else weights=Array.from(lat,(v)=>Math.cos(Number(v)*Math.PI/180));
      rows=tas.shape[1];cols=tas.shape[2];crow=tas.chunks[1];ccol=tas.chunks[2];
      weightAt=(r)=>weights[r];key=(ti,j,k)=>`${ti}.${j}.${k}`;
    }
    const monthly=[],defects=[]; let done=0;
    for(let t=0;t<tas.shape[0];t+=tas.chunks[0]) {
      const count=Math.min(tas.chunks[0],tas.shape[0]-t);
      const totals=new Float64Array(count),weightTotals=new Float64Array(count);
      for(let j=0;j<rows;j+=crow) for(let k=0;k<cols;k+=ccol) {
        const values=await readChunk(base,'tas',key(t/tas.chunks[0],j/crow,k/ccol),meta,fetchImpl);
        /* Zarr v2 stores an edge chunk at the FULL chunk shape, padded, so the
           strides are the chunk's own dimensions, not the trimmed extent. */
        const cj=crow,ck=ccol;
        const nj=Math.min(cj,rows-j),nk=Math.min(ck,cols-k);
        for(let x=0;x<count;x++) for(let y=0;y<nj;y++) for(let z=0;z<nk;z++) {
          const v=Number(values[(x*cj+y)*ck+z]),w=weightAt(j+y,k+z);
          if(Number.isFinite(v)&&v<1e19&&Number.isFinite(w)&&w>0) {totals[x]+=v*w;weightTotals[x]+=w;}
        }
        onProgress?.({model:entry.model,done:++done,total:Math.ceil(tas.shape[0]/tas.chunks[0])*Math.ceil(rows/crow)*Math.ceil(cols/ccol),unit:'chunks'});
      }
      for(let x=0;x<count;x++) if(stamps[t+x]?.year>=years[0]&&stamps[t+x]?.year<=years[1]) {
        let value=weightTotals[x]?totals[x]/weightTotals[x]:NaN;
        /* A global-mean near-surface air temperature outside 200-330 K is
           physically impossible, so it is a broken field, not weather. Found
           live 2026-11-02: E3SM-1-1-ECA's 2000-01 (and 2007-01) tas on
           cmip6-pds is all 0.0, which averaged in as a real month and pulled
           an 11-model ensemble from 0.80 to 0.56 C. The month becomes missing,
           so its year drops and the inclusion rule decides, naming the defect. */
        if(Number.isFinite(value)&&(value<PLAUSIBLE_K[0]||value>PLAUSIBLE_K[1])) {
          defects.push({year:stamps[t+x].year,month:stamps[t+x].month,value});
          value=NaN;
        }
        monthly.push({...stamps[t+x],value});
      }
    }
    const annual=annualMeans(monthly);
    let reason=inclusion(annual,years,baseline);
    if(reason&&defects.length) {
      const d=defects[0],when=`${d.year}-${String(d.month).padStart(2,'0')}`;
      reason=`the archive's ${when} field reads ${Math.round(d.value)} K (impossible)`+
        (defects.length>1?`; ${defects.length} such months`:'')+`; ${reason}`;
    }
    if(reason) return {model:entry.model,excluded:reason,...(defects.length?{defects}:{})};
    return {model:entry.model,member:entry.member,units:'K',...(defects.length?{defects}:{}),
      series:annual.map(({year,value})=>({start:`${year}-01-01`,end:`${year}-12-31`,value}))};
  } catch(e) {return {model:entry.model,excluded:e.message};}
}
export async function readRuns(entries,{years=[1850,2014],baseline=[1850,1900],fetchImpl=globalThis.fetch,onProgress,concurrency=4}={}) {
  const results=new Array(entries.length);let next=0,completed=0;
  await Promise.all(Array.from({length:Math.min(concurrency,entries.length)},async()=>{
    while(next<entries.length) {const i=next++;results[i]=await readRun(entries[i],{years,baseline,fetchImpl,onProgress});
      onProgress?.({done:++completed,total:entries.length,unit:'models'});}
  }));
  return {runs:results.filter((r)=>r.series),excluded:results.filter((r)=>r.excluded).map(({model,excluded})=>({model,reason:excluded}))};
}

/** What this archive is, for the archive tiles. Facts probed 2026-11-02. */
export const CMIP6_INFO = Object.freeze({
  id: 'cmip6', title: 'CMIP6 historical models', provider: 'CMIP6 on AWS Open Data (Pangeo copy)',
  holds: 'Monthly near-surface air temperature (tas) from 64 climate models, one run each',
  coverage: { start: '1850-01-01', end: '2014-12-31' },
  usedBy: 'the step that reads climate model runs',
});
