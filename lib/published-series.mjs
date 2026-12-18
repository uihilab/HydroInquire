export const HADCRUT5 = {
  id: 'hadcrut5', title: 'HadCRUT5 global annual',
  url: 'https://www.metoffice.gov.uk/hadobs/hadcrut5/data/HadCRUT.5.0.2.0/analysis/diagnostics/HadCRUT.5.0.2.0.analysis.summary_series.global.annual.csv',
  baseline: [1961, 1990],
};

function rowFields(line) {
  const fields=[]; let field='',quoted=false;
  for(let i=0;i<line.length;i++) {
    const c=line[i];
    if(c==='"') {if(quoted&&line[i+1]==='"'){field+='"';i++;}else quoted=!quoted;}
    else if(c===','&&!quoted) {fields.push(field.trim());field='';}
    else field+=c;
  }
  fields.push(field.trim());return fields;
}
export function parseYearValueCsv(text) {
  const lines=text.split(/\r?\n/).filter(Boolean),header=rowFields(lines.shift()??'');
  const firstValue=header.findIndex((h,i)=>i>0&&/(anomaly|temperature|value|mean)/i.test(h));
  const anomalyColumn=header.findIndex((h,i)=>i>0&&/anomaly/i.test(h));
  const series=[];
  for(const line of lines) {
    const fields=rowFields(line),match=/^(\d{4})(?:\D|$)/.exec(fields[0]??'');
    if(!match) continue;
    const candidates=anomalyColumn>0?[anomalyColumn]:fields.map((_,i)=>i).slice(1);
    const value=candidates.map((i)=>fields[i]).filter((s)=>s!==''&&s!=null)
      .map(Number).find(Number.isFinite);
    if(value===undefined) continue;
    const year=Number(match[1]);
    series.push({start:`${year}-01-01`,end:`${year}-12-31`,value});
  }
  return {series,units:/(deg\s*c|celsius|anomaly)/i.test(header[firstValue]??'')?'degC':header[firstValue]??''};
}
export async function readPublished(sourceIdOrUrl,{fetchImpl=globalThis.fetch}={}) {
  const known=sourceIdOrUrl===HADCRUT5.id;
  const url=known?HADCRUT5.url:sourceIdOrUrl;
  const response=await safeFetch(url,{fetchImpl,timeoutMs:120_000});
  if(!response.ok) throw new Error(`Published series: HTTP ${response.status}`);
  const text=await response.text(),parsed=parseYearValueCsv(text);
  if(!parsed.series.length) throw new Error('Published series has no numeric annual values');
  return {...parsed,bytes:Buffer.byteLength(text),...(known?{baseline:HADCRUT5.baseline,title:HADCRUT5.title}:{})};
}
import { safeFetch } from './sources/safety.mjs';

/** What this archive is, for the archive tiles. */
export const HADCRUT5_INFO = Object.freeze({
  id: 'hadcrut5', title: 'HadCRUT5 observations', provider: 'Met Office Hadley Centre / UEA',
  holds: 'Observed global annual temperature anomaly, relative to 1961–1990',
  coverage: { start: '1850-01-01', end: null },
  usedBy: 'the step that reads observed global temperature',
});
