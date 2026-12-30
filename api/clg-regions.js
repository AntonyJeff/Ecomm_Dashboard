import { google } from 'googleapis';
import { getUserFromReq } from './auth.js';

// One sheet per (region, stage). Rolling out stage by stage -- only the sheets
// that actually exist get real data; the rest resolve to an empty/zeroed
// response until their sync is wired up (see daily_sync.py REGION_LEAD_FILTERS
// / IQL_LEAD_FILTERS etc).
const REGION_SHEETS = {
  India: { lead: 'india_ecomm_lead', iql: 'india_ecomm_iql', mql: 'india_ecomm_mql', sql: 'india_ecomm_sql' },
  SEA: { lead: 'sea_ecomm_lead', iql: 'sea_ecomm_iql', mql: 'sea_ecomm_mql', sql: 'sea_ecomm_sql' },
  EU: { lead: 'eu_ecomm_lead', iql: 'eu_ecomm_iql', mql: 'eu_ecomm_mql', sql: 'eu_ecomm_sql' },
  LATAM: { lead: 'latam_ecomm_lead', iql: 'latam_ecomm_iql', mql: 'latam_ecomm_mql', sql: 'latam_ecomm_sql' },
  MEA: { lead: 'mea_ecomm_lead', iql: 'mea_ecomm_iql', mql: 'mea_ecomm_mql', sql: 'mea_ecomm_sql' },
};

const BFSI_REGION_SHEETS = {
  India: 'bfsi_india',
  SEA: 'bfsi_sea',
};

// DIMI pod: Lead report already carries all 8 "Lead Status" values natively
// (Lead_Qualification_Indicator__c), so -- unlike BFSI/Ecomm -- no separate
// IQL/MQL stage-derived sub-queries are needed to build the Leads tab's
// columns; SQL is a genuinely separate Opportunity+Product-level report,
// synced into its own sheet (see daily_sync.py sync_dimi_sql_for_region).
const DIMI_LEAD_REGION_SHEETS = {
  India: 'dimi_india',
  SEA: 'dimi_sea',
  MEA: 'dimi_mea',
};
const DIMI_SQL_REGION_SHEETS = {
  India: 'dimi_india_sql',
  SEA: 'dimi_sea_sql',
  MEA: 'dimi_mea_sql',
};

// Matches the report's own column order (confirmed live against the actual
// Lead_Qualification_Indicator__c values returned for India's Leads report --
// this happens to be alphabetical).
const DIMI_STATUS_ORDER = [
  'Demo Lead', 'Disqualified Lead', 'Engaged Lead', 'IQL', 'MQL',
  'Non Demo Lead', 'Non MQL', 'SQL',
];
const DIMI_STATUS_RANK = new Map(DIMI_STATUS_ORDER.map((v, i) => [v, i]));

const BFSI_STAGE_FILTER = {
  iql: { field: 'Meeting_Booked__c', dateField: 'Meeting_Booked_Date__c' },
  mql: { field: 'Meeting_Executed__c', dateField: 'Meeting_Executed_Date__c' },
  sql: { field: 'IsConverted', dateField: 'SQL_Change_Date__c' },
};

function filterBfsiRows(allRows, stageKey) {
  if (stageKey === 'lead' || allRows.length < 2) return allRows;
  const cfg = BFSI_STAGE_FILTER[stageKey];
  if (!cfg) return allRows;
  const headers = allRows[0];
  const colIdx = findCol(headers, cfg.field);
  if (colIdx < 0) return [headers];
  return [headers, ...allRows.slice(1).filter(row => {
    const val = (row[colIdx] || '').toString().trim().toLowerCase();
    return val === 'true';
  })];
}

// DIMI's IQL/MQL tabs: a simple filtered subset of the same Lead sheet the
// Leads tab already uses, matched on the raw Lead_Qualification_Indicator__c
// value -- DIMI's report has no separate per-stage date field (no
// Meeting_Booked_Date__c equivalent was given), so these reuse CreatedDate.
function filterDimiRowsByStatus(allRows, statusValue) {
  if (allRows.length < 2) return allRows;
  const headers = allRows[0];
  const colIdx = findCol(headers, 'Lead_Qualification_Indicator__c');
  if (colIdx < 0) return [headers];
  return [headers, ...allRows.slice(1).filter(row => (row[colIdx] || '').toString().trim() === statusValue)];
}

// BFSI's "MRR" column on the Leads tab -- same idea as Ecomm's injectMrrColumn/
// computeSqlByRow (dollar value behind the existing Converted (SQL) leads),
// but reads the MRR straight off each SQL (converted) lead's own row instead
// of joining against a separate Opportunity sheet, since BFSI has no
// dedicated SQL report of its own: daily_sync.py's sync_bfsi_for_region
// already fetches each converted lead's linked Opportunity's MRR via
// Lead.ConvertedOpportunityId and writes it onto the same row as
// Product_Amount_MRR__c. Keyed by quarter(SQL_Change_Date__c) + LeadSource
// bucket -- deliberately the SAME key convention computeStageCountByRow uses
// for the "Converted (SQL)" column it sits beside, so a row's MRR cell lines
// up with that row's own SQL count.
function computeBfsiMrrByRow(sqlRows, dateFieldName, startTS, endTS) {
  const byRow = new Map(); // `${quarter}||${subSource}` -> { mrr, cell }
  if (sqlRows.length < 2) return byRow;

  const h = sqlRows[0];
  const cols = {
    dateField: findCol(h, dateFieldName),
    leadSource: findCol(h, 'LeadSource'),
    mrr: findCol(h, 'Product_Amount_MRR__c'),
  };

  for (let i = 1; i < sqlRows.length; i++) {
    const row = sqlRows[i];
    const ts = parseDate(row[cols.dateField]);
    if (!inRange(ts, startTS, endTS)) continue;

    const subSource = mapLeadSourceToBucket(row[cols.leadSource]);
    const quarter = fyQuarterLabel(ts);
    const mrrVal = parseFloat(row[cols.mrr]) || 0;

    const key = `${quarter}||${subSource}`;
    if (!byRow.has(key)) byRow.set(key, { mrr: 0, cell: emptyCell() });
    byRow.get(key).mrr += mrrVal;
  }
  return byRow;
}

// Same org domain daily_sync.py logs into (SF_LOGIN_URL there) -- a bare
// "<base>/<15-or-18-char Id>" URL redirects to that record's detail page
// regardless of Lightning vs Classic, including converted leads.
const SF_RECORD_BASE_URL = 'https://netcore.my.salesforce.com';

// TAL/Non-TAL classification input -- see sync/daily_sync.py's sync_accounts()
// for how this tab is populated (Marketing Region + Website Category filter,
// no date bound -- a genuinely pre-existing TAL account can predate our
// tracked lead history entirely).
const ACCOUNTS_TAB_NAME = 'Global Ecomm TAL';

// Leads pivots/charts by Sub Lead Source with a colored breakdown (matches the
// "Digital India Ecomm Funnel View" report). IQL/MQL/SQL pivot by Lead Source
// instead, and their top chart is a single plain bar per quarter with no
// sub-category color breakdown (matches the "...IQL Funnel View" report).
const METRICS_FULL = [
  { key: 'leadAge', label: 'Sum of Lead age', bold: false },
  { key: 'ndl', label: 'Sum of NDL', bold: false },
  { key: 'count', label: 'Record Count', bold: true },
];
// MQL's report table has no Lead Age column at all, and its own metric labels
// ("Sum NDL" / "Count") -- reproduced exactly rather than reusing Leads/IQL's.
const METRICS_MQL = [
  { key: 'ndl', label: 'Sum NDL', bold: false },
  { key: 'count', label: 'Count', bold: true },
];
// The Leads tab's own Lead Status crosstab (added per user request, on top of
// the original report) drops Lead Age entirely -- only this stage's KPI tiles
// and table use this metric set; IQL/MQL keep Lead Age untouched.
const METRICS_LEAD_STATUS = [
  { key: 'ndl', label: 'NDL', bold: false },
  { key: 'count', label: 'Leads', bold: true },
];

// DIMI's Leads tab: rows by Lead Source (its report has no Sub Lead Source
// grouping), columns are the raw Lead_Qualification_Indicator__c value
// (not the standard Status field) -- preserved as its own 8-status taxonomy
// per the project's "replicate, don't normalize" rule, rather than collapsed
// into Ecomm/BFSI's 4-bucket Total/IQL/MQL/SQL/Disqualified shape.
const DIMI_STAGE_CONFIG = {
  label: 'Leads', rowField: 'LeadSource', rowFieldLabel: 'Lead Source',
  chartMode: 'breakdown', dateField: 'CreatedDate', dateFieldLabel: 'Create Date',
  outerField: 'quarter', metrics: METRICS_LEAD_STATUS,
  statusField: 'Lead_Qualification_Indicator__c',
  statusRank: DIMI_STATUS_RANK,
  blankRowDimLabel: '-',
  includeRecordDetail: true,
  extraTotalColumn: { label: 'Total Leads' },
};

// Defaults, keyed by stage. Each region's ACTUAL report can (and does) differ
// from these -- e.g. SEA's IQL groups by Owner Team where India's groups by
// Lead Source, and SEA's MQL keeps Quarter as the outer/merged column where
// India's reverses it. REGION_STAGE_OVERRIDES below patches those per region;
// getStageConfig() merges default + override so most regions need zero
// overrides and only the real differences are called out.
const STAGE_DEFAULTS = {
  lead: {
    label: 'Leads', rowField: 'Sub_Lead_Source_Category__c', rowFieldLabel: 'Sub Lead Source',
    chartMode: 'breakdown', dateField: 'CreatedDate', dateFieldLabel: 'Create Date',
    outerField: 'quarter', metrics: METRICS_LEAD_STATUS,
    // The Leads tab collapses every pre-funnel status (Event attendee Open,
    // Open - Not Contacted, Attempting Contact, Engaged Lead, and anything
    // else not explicitly listed here -- future/unexpected statuses fall
    // into this bucket too, staying visible instead of silently vanishing)
    // into one "Leads" column, then shows the funnel-milestone statuses as
    // their own named, IQL/MQL/SQL-tagged columns, with Disqualified last.
    // Fixed column order (not data-driven like IQL/MQL) so columns don't
    // reshuffle or disappear as the date range changes. Scoped to this stage
    // only -- IQL/MQL keep their own dynamic per-status columns untouched.
    statusGroups: {
      order: ['Leads', 'Meeting booked (IQL)', 'Meeting Executed (MQL)', 'Converted (SQL)', 'Disqualified Lead'],
      mapStatus: (status) => {
        if (status === 'Meeting booked') return 'Meeting booked (IQL)';
        if (status === 'Meeting Executed') return 'Meeting Executed (MQL)';
        if (status === 'Converted') return 'Converted (SQL)';
        if (status === 'Disqualified MQL') return 'Disqualified Lead';
        return 'Leads';
      },
    },
    // A blank Sub Lead Source means the lead came in without any sub-source
    // tagging at all -- i.e. straight inbound, not attributable to a specific
    // channel. Only the Leads tab's rowField (Sub Lead Source) gets this
    // label; IQL/MQL's blank row-dimension values (LeadSource/Owner Team)
    // still fall back to the generic '-'.
    blankRowDimLabel: 'Inbound Leads',
    // Powers the click-to-see-leads popup on this tab's Status cells (not
    // extended to IQL/MQL, which use the same buildStage() but don't need it).
    includeRecordDetail: true,
  },
  iql: {
    label: 'IQL', rowField: 'LeadSource', rowFieldLabel: 'Lead Source',
    chartMode: 'simple', dateField: 'Meeting_Booked_Date__c', dateFieldLabel: 'Meeting Booked Date',
    outerField: 'quarter', metrics: METRICS_FULL,
  },
  mql: {
    label: 'MQL', rowField: 'Owner_Team__c', rowFieldLabel: 'Owner Team',
    chartMode: 'simple', dateField: 'Meeting_Executed_Date__c', dateFieldLabel: 'Meeting Executed Date',
    outerField: 'row', metrics: METRICS_MQL,
  },
  // SQL is NOT built from this generic Lead-based config at all -- it's a
  // different object (Opportunity/OpportunityLineItem/Account, report type
  // "Opportunities with Products"), with no Lead Status cross-tab, 6 metrics
  // instead of 2-3, and a 3-level row hierarchy with two subtotal levels. See
  // buildSqlStage below, SQL_REGION_CONFIG, and its dedicated dispatch in the
  // handler.
};

const REGION_STAGE_OVERRIDES = {
  SEA: {
    // SEA's IQL groups by Owner Team, not Lead Source.
    iql: { rowField: 'Owner_Team__c', rowFieldLabel: 'Owner Team' },
    // SEA's MQL keeps Quarter as the outer column (unlike India's reversal).
    mql: { outerField: 'quarter' },
  },
  EU: {
    // EU's IQL groups by Owner Team, not Lead Source (same shape as SEA).
    iql: { rowField: 'Owner_Team__c', rowFieldLabel: 'Owner Team' },
    // EU's MQL keeps Quarter as the outer column (same shape as SEA).
    mql: { outerField: 'quarter' },
  },
};

function getStageConfig(region, stageKey) {
  return { ...STAGE_DEFAULTS[stageKey], ...((REGION_STAGE_OVERRIDES[region] || {})[stageKey] || {}) };
}

// SQL's KPI tiles vary by region too -- SEA's report has no "Total Factors
// SDR Tracker" tile at all (only 5 tiles vs. India's 6). Kept exactly as each
// report shows it rather than forcing a uniform tile set.
// SEA's SQL report filters on "SQL Change Date: Current FY" -- the same
// dynamic fiscal-year-to-date window as India's SQL report, driven by the
// shared date-range picker like every other tab. (Earlier this was
// mis-implemented as a fixed prior-FY window; corrected after the user
// confirmed the report's actual filter text.)
const SQL_REGION_CONFIG = {
  India: { kpiKeys: ['recordCount', 'opportunityCount', 'engagementScore', 'sdrTracker', 'mrr', 'arr'], chartMetric: 'opportunityCount' },
  // SEA's SQL report filters on "SQL Change Date: Previous FY (01-Apr-2025 -
  // 31-Mar-2026)" -- a genuinely FIXED window (same shape as EU's), not the
  // dashboard's general date-range control -- confirmed directly by the user.
  SEA: {
    kpiKeys: ['recordCount', 'engagementScore', 'mrr', 'opportunityCount', 'arr'],
    // SEA's chart is "Sum of Product Amount(MRR)", not opportunity count.
    chartMetric: 'mrr',
    fixedDateRange: ['2025-04-01', '2026-03-31'],
  },
  // EU's SQL report filters on "SQL Change Date: Previous FY (01-Apr-2025 -
  // 31-Mar-2026)" -- a genuinely FIXED window. Verified live: 0 matching
  // opportunities currently exist in that window. kpiKeys/chartMetric default
  // to India's full tile set since the user hasn't yet shared the EU SQL
  // report's actual KPI tiles/chart -- flagged for confirmation once EU has
  // real SQL data to check against.
  EU: {
    kpiKeys: ['recordCount', 'opportunityCount', 'engagementScore', 'sdrTracker', 'mrr', 'arr'],
    chartMetric: 'opportunityCount',
    fixedDateRange: ['2025-04-01', '2026-03-31'],
  },
};

const findCol = (headers, name) => headers.findIndex(h => (h || '').toString().trim().toLowerCase() === name.toLowerCase());

// Google Sheets serial dates (day count since 1899-12-30) show up when a column
// is date-formatted; plain strings show up otherwise. Both are normalized to a
// UTC-midnight timestamp so range comparisons never drift on timezone.
function parseDate(val) {
  if (!val && val !== 0) return null;
  let d;
  if (typeof val === 'number') {
    d = new Date((val - 25569) * 86400000);
  } else {
    d = new Date(val);
  }
  if (isNaN(d.getTime())) return null;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function dayTS(dateStr) {
  const d = new Date(dateStr);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function inRange(ts, startTS, endTS) {
  return ts !== null && ts >= startTS && ts <= endTS;
}

// India's fiscal year: Q1 = Apr-Jun, Q2 = Jul-Sep, Q3 = Oct-Dec, Q4 = Jan-Mar
// (Jan-Mar belongs to the FY that started the previous April) -- matches the
// "Q1 FY2026" / "Q2 FY2026" labels in the source Salesforce reports.
function fyQuarterLabel(ts) {
  const d = new Date(ts);
  const month = d.getUTCMonth();
  const year = d.getUTCFullYear();
  if (month >= 3 && month <= 5) return `Q1 FY${year}`;
  if (month >= 6 && month <= 8) return `Q2 FY${year}`;
  if (month >= 9 && month <= 11) return `Q3 FY${year}`;
  return `Q4 FY${year - 1}`;
}

function fyQuarterSort(label) {
  const [q, fy] = label.split(' FY');
  return Number(fy) * 10 + Number(q[1]);
}

// Lead.Status picklist, in Salesforce's own metadata-defined order (the report's
// "sorted by Lead Status, ascending picklist order"). The API value and its
// display label differ for one entry: 'Disqualified MQL' is labeled
// "Disqualified Lead" in this org -- verified against the report's column header.
const STATUS_DEFS = [
  ['Registered', 'Registered'],
  ['Asset Download', 'Asset Download'],
  ['Event attendee Open', 'Event attendee Open'],
  ['Event attendee Closed', 'Event attendee Closed'],
  ['Open - Not Contacted', 'Open - Not Contacted'],
  // SEA's org data uses this value with no hyphen -- a genuinely distinct
  // literal string from 'Open - Not Contacted' above, kept as its own column
  // rather than merged/normalized (verified live: India/EU use the hyphenated
  // form, SEA does not).
  ['Open Not Contacted', 'Open Not Contacted'],
  ['Attempting Contact', 'Attempting Contact'],
  ['Engaged Lead', 'Engaged Lead'],
  ['Meeting booked', 'Meeting booked'],
  ['Meeting Executed', 'Meeting Executed'],
  ['Disqualified MQL', 'Disqualified Lead'],
  ['Converted', 'Converted'],
];
const STATUS_LABEL = new Map(STATUS_DEFS);
const STATUS_RANK = new Map(STATUS_DEFS.map(([v], i) => [v, i]));

function emptyCell() {
  return { leadAge: 0, ndl: 0, count: 0, records: [] };
}
function addToCell(cell, leadAge, isNdl, record) {
  cell.leadAge += leadAge;
  cell.ndl += isNdl ? 1 : 0;
  cell.count += 1;
  // Only populated for stages that opt in (Leads tab's clickable Status
  // cells) and only on the per-status cell itself, never on row/column/grand
  // totals -- those stay plain numbers by design.
  if (record) cell.records.push(record);
}

function outerInnerLabels(stageCfg) {
  return stageCfg.outerField === 'row'
    ? { outerLabel: stageCfg.rowFieldLabel, innerLabel: stageCfg.dateFieldLabel }
    : { outerLabel: stageCfg.dateFieldLabel, innerLabel: stageCfg.rowFieldLabel };
}

function emptyStageResult(stageCfg) {
  return {
    totalRecords: 0, totalLeadAge: 0, totalNDL: 0,
    chartMode: stageCfg.chartMode, dateAxisLabel: stageCfg.dateFieldLabel,
    subSourceOrder: [], chart: [],
    pivot: { statusColumns: [], rows: [], columnTotals: [], grandTotal: emptyCell(), metrics: stageCfg.metrics, ...outerInnerLabels(stageCfg) },
  };
}

function buildStage(rows, startTS, endTS, stageCfg) {
  if (rows.length < 2) return emptyStageResult(stageCfg);

  const h = rows[0] || [];
  const cols = {
    createdDate: findCol(h, stageCfg.dateField),
    rowDim: findCol(h, stageCfg.rowField),
    leadSource: findCol(h, 'LeadSource'),
    ndl: findCol(h, 'NDL__c'),
    status: findCol(h, stageCfg.statusField || 'Status'),
    leadAge: findCol(h, 'Lead_age__c'),
    id: findCol(h, 'Id'),
    name: findCol(h, 'Name'),
    company: findCol(h, 'Company'),
    title: findCol(h, 'Title'),
    // "Source" in the click-through modal -- Source__c holds the actual ad
    // campaign name in this org (same naming convention as the LinkedIn/
    // Facebook sheets, e.g. "Q127_IN_Ecomm_Retail_jew_..."); Utm_Campaign__c
    // is the fallback for leads where Source__c is blank instead.
    source: findCol(h, 'Source__c'),
    utmCampaign: findCol(h, 'Utm_Campaign__c'),
  };

  let totalRecords = 0;
  let totalLeadAge = 0;
  let totalNDL = 0;
  const byQuarterRowDim = new Map(); // quarter -> Map(rowDimValue -> count)
  const rowDimTotals = new Map();

  // Pivot: quarter -> rowDimValue -> status -> {leadAge, ndl, count}
  const pivotCells = new Map();
  const rowTotals = new Map(); // `${quarter}||${rowDimValue}` -> cell
  const colTotals = new Map(); // status -> cell
  const grandTotal = emptyCell();
  const statusesSeen = new Set();

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const ts = parseDate(row[cols.createdDate]);
    if (!inRange(ts, startTS, endTS)) continue;

    // Lead_age__c is a stored Salesforce field (not recalculated live) --
    // summing today's-date minus CreatedDate drifts from the report, especially
    // for Converted leads whose age appears to freeze rather than keep growing.
    const leadAge = parseFloat(row[cols.leadAge]) || 0;
    const isNdl = (row[cols.ndl] || '').toString().trim().toLowerCase() === 'true';

    totalRecords += 1;
    totalLeadAge += leadAge;
    if (isNdl) totalNDL += 1;

    // Growth Marketing leads don't carry that value in Sub_Lead_Source_
    // Category__c at all (verified live: LeadSource='Growth Marketing' leads
    // have Sub_Lead_Source_Category__c scattered across Google Ads/Website-SEO/
    // Social Media Marketing/etc, or blank) -- they were bleeding into those
    // other rows' Total Leads counts instead of their own "Growth Marketing"
    // row, while IQL/MQL/SQL (which bucket by LeadSource, not Sub Lead Source
    // Category) correctly grouped them there. Reroute by LeadSource here too,
    // so a Growth-Marketing-sourced lead lands on the same "Growth Marketing"
    // row across every column, matching the other stages' axis.
    const isGrowthMarketingLead = stageCfg.rowField === 'Sub_Lead_Source_Category__c'
      && (row[cols.leadSource] || '').toString().trim() === 'Growth Marketing';
    const rowDimValue = isGrowthMarketingLead
      ? 'Growth Marketing'
      : (row[cols.rowDim] || '').toString().trim() || (stageCfg.blankRowDimLabel || '-');
    const quarter = fyQuarterLabel(ts);
    if (!byQuarterRowDim.has(quarter)) byQuarterRowDim.set(quarter, new Map());
    const qMap = byQuarterRowDim.get(quarter);
    qMap.set(rowDimValue, (qMap.get(rowDimValue) || 0) + 1);
    rowDimTotals.set(rowDimValue, (rowDimTotals.get(rowDimValue) || 0) + 1);

    const rawStatus = (row[cols.status] || '').toString().trim() || '-';
    const status = stageCfg.statusGroups ? stageCfg.statusGroups.mapStatus(rawStatus) : rawStatus;
    statusesSeen.add(status);

    const record = stageCfg.includeRecordDetail
      ? {
          id: row[cols.id] || '',
          name: (row[cols.name] || '').toString().trim() || row[cols.id] || '(no name)',
          company: (row[cols.company] || '').toString().trim(),
          title: (row[cols.title] || '').toString().trim(),
          source: pickSourceField(row[cols.rowDim], row[cols.source], row[cols.utmCampaign]),
        }
      : null;

    if (!pivotCells.has(quarter)) pivotCells.set(quarter, new Map());
    const qPivot = pivotCells.get(quarter);
    if (!qPivot.has(rowDimValue)) qPivot.set(rowDimValue, new Map());
    const rPivot = qPivot.get(rowDimValue);
    if (!rPivot.has(status)) rPivot.set(status, emptyCell());
    addToCell(rPivot.get(status), leadAge, isNdl, record);

    // rowTotals collects records too (unlike colTotals/grandTotal below) --
    // the Leads tab's "Leads" column reuses this cell wholesale (see the
    // statusGroups override past the main loop) so its click-through shows
    // every record in the bucket, not just those whose Status maps to 'Leads'.
    const rowKey = `${quarter}||${rowDimValue}`;
    if (!rowTotals.has(rowKey)) rowTotals.set(rowKey, emptyCell());
    addToCell(rowTotals.get(rowKey), leadAge, isNdl, record);

    if (!colTotals.has(status)) colTotals.set(status, emptyCell());
    addToCell(colTotals.get(status), leadAge, isNdl);

    addToCell(grandTotal, leadAge, isNdl);
  }

  // Stable category order across quarters (by overall volume) so a row
  // dimension value keeps the same color/position everywhere, not reshuffled.
  const subSourceOrder = [...rowDimTotals.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);

  const quarters = [...byQuarterRowDim.keys()].sort((a, b) => fyQuarterSort(a) - fyQuarterSort(b));
  const chart = quarters.map(quarter => {
    if (stageCfg.chartMode === 'simple') {
      const total = [...byQuarterRowDim.get(quarter).values()].reduce((a, b) => a + b, 0);
      return { quarter, bars: [{ subSource: 'Total', count: total }] };
    }
    return {
      quarter,
      bars: subSourceOrder
        .map(rowDimValue => ({ subSource: rowDimValue, count: byQuarterRowDim.get(quarter).get(rowDimValue) || 0 }))
        .filter(b => b.count > 0),
    };
  });

  // Leads tab: fixed group order regardless of what's seen in this date range
  // (so columns don't reshuffle/disappear when the filter changes). IQL/MQL:
  // dynamic, data-driven order in Salesforce's own picklist rank, as before.
  // 'Leads' displays as "Total Leads" (the Total column duplicated it exactly
  // since this column already reuses rowTotal, so Total was dropped and this
  // column renamed instead) -- value stays 'Leads' for internal matching.
  const LEADS_COLUMN_LABEL_OVERRIDES = { Leads: 'Total Leads' };
  const statusRank = stageCfg.statusRank || STATUS_RANK;
  const statusColumns = stageCfg.statusGroups
    ? stageCfg.statusGroups.order.map(value => ({ value, label: LEADS_COLUMN_LABEL_OVERRIDES[value] || value }))
    : [...statusesSeen]
        .sort((a, b) => (statusRank.get(a) ?? 99) - (statusRank.get(b) ?? 99))
        .map(value => ({ value, label: STATUS_LABEL.get(value) || value }));

  // Row hierarchy: Leads/IQL/SQL nest rowDim inside Quarter (Quarter is the
  // merged/rowspan-ed outer column); MQL reverses this -- Quarter nests inside
  // the row dimension (Owner Team is the merged outer column) -- matching
  // each report's own "sorted by X" axis exactly. `quarter`/`subSource` below
  // are reused as generic outer/inner slots so the frontend's rendering
  // (which rowspans on `.quarter` and shows `.subSource` beside it) works
  // unchanged regardless of which field is actually outermost.
  const pivotRows = [];
  if (stageCfg.outerField === 'row') {
    const outerValues = [...rowDimTotals.keys()].sort((a, b) => a.localeCompare(b));
    for (const rowDimValue of outerValues) {
      const innerQuarters = quarters.filter(q => (pivotCells.get(q) || new Map()).has(rowDimValue));
      for (const quarter of innerQuarters) {
        const rPivot = pivotCells.get(quarter).get(rowDimValue);
        pivotRows.push({
          quarter: rowDimValue,
          subSource: quarter,
          cells: statusColumns.map(({ value }) => rPivot.get(value) || emptyCell()),
          rowTotal: rowTotals.get(`${quarter}||${rowDimValue}`),
        });
      }
    }
  } else {
    for (const quarter of quarters) {
      const rowDimValues = [...rowDimTotals.keys()]
        .filter(v => (pivotCells.get(quarter) || new Map()).has(v))
        .sort((a, b) => subSourceOrder.indexOf(a) - subSourceOrder.indexOf(b));
      for (const rowDimValue of rowDimValues) {
        const rPivot = pivotCells.get(quarter).get(rowDimValue);
        pivotRows.push({
          quarter,
          subSource: rowDimValue,
          cells: statusColumns.map(({ value }) => rPivot.get(value) || emptyCell()),
          rowTotal: rowTotals.get(`${quarter}||${rowDimValue}`),
        });
      }
    }
  }

  const columnTotals = statusColumns.map(({ value }) => colTotals.get(value) || emptyCell());

  // Leads tab only: the "Leads" column is being rebuilt to mean "every record
  // in this bucket" (regardless of its own Status) rather than "only records
  // whose Status maps to the 'Leads' group" -- rowTotals/grandTotal already
  // accumulate unconditionally every iteration above, so swapping them in
  // here gives the full count (and, for rowTotal, the full record list) for
  // free without a second pass over the data.
  if (stageCfg.statusGroups) {
    const leadsColIdx = statusColumns.findIndex(c => c.value === 'Leads');
    if (leadsColIdx !== -1) {
      for (const row of pivotRows) row.cells[leadsColIdx] = row.rowTotal;
      columnTotals[leadsColIdx] = grandTotal;
    }
  }

  // DIMI's Leads tab (no statusGroups collapsing -- its 8 raw statuses stay
  // as their own columns per the "replicate, don't normalize" rule) has no
  // column anywhere that sums to the full row/grand total the way Ecomm/
  // BFSI's "Total Leads" column does. Prepend a synthetic column backed by
  // the same always-accumulated rowTotal/grandTotal cells, rather than
  // collapsing or reordering the real status columns.
  if (stageCfg.extraTotalColumn) {
    statusColumns.unshift({ value: '__total__', label: stageCfg.extraTotalColumn.label || 'Total Leads' });
    columnTotals.unshift(grandTotal);
    for (const row of pivotRows) row.cells.unshift(row.rowTotal);
  }

  const pivot = {
    statusColumns,
    rows: pivotRows,
    columnTotals,
    grandTotal,
    metrics: stageCfg.metrics,
    ...outerInnerLabels(stageCfg),
  };

  return {
    totalRecords, totalLeadAge, totalNDL,
    chartMode: stageCfg.chartMode, dateAxisLabel: stageCfg.dateFieldLabel,
    subSourceOrder, chart, pivot,
  };
}

// -- Leads tab's "MRR" column: attributes each SQL opportunity's MRR back to
// the Sub Lead Source / Create Date quarter of the LEAD it converted from
// (added per user request -- confirmed: only opportunities whose SQL Change
// Date falls in the SAME selected date range count, matching how the SQL
// tab itself already scopes MRR; and this is deliberately the dollar value
// behind the existing "Converted (SQL)" leads, not an independent bucket).
// Reads the region's own SQL sheet directly rather than SQL's own pivot
// output, since Lead_Sub_Lead_Source_Category__c/Lead_CreatedDate (added to
// daily_sync.py's SQL sync for exactly this) aren't part of that pivot.
// Leads tab Converted (SQL) column + MRR column: both computed in one pass
// over the SQL sheet (OpportunityLineItem rows, deduped by OpportunityId --
// "multiple line items per opportunity" would otherwise double/triple count
// both the deal and its revenue). Both inclusion AND the bucket's quarter
// come from SQL_Change_Date__c (matching IQL/MQL's own-date-field pattern --
// NOT the originating lead's CreatedDate, which can land in an earlier
// quarter than the actual conversion; confirmed live, 13/25 India SQL line
// items have a Lead_CreatedDate quarter different from their SQL_Change_Date
// quarter, including one lead created Dec 2025 that converted Apr 2026).
// LeadSource (mapped through mapLeadSourceToBucket below, matching IQL/MQL's
// axis) is still traced back via Lead_LeadSource, added to the sheet at sync
// time. Opportunities with no traceable lead are excluded rather than
// guessed at.
function computeSqlByRow(sqlRows, startTS, endTS) {
  const byRow = new Map(); // `${quarter}||${subSource}` -> { mrr, cell }
  if (sqlRows.length < 2) return byRow;

  const h = sqlRows[0];
  const cols = {
    oppId: findCol(h, 'OpportunityId'),
    sqlChangeDate: findCol(h, 'SQL_Change_Date__c'),
    mrr: findCol(h, 'Product_Amount_MRR__c'),
    leadSource: findCol(h, 'Lead_LeadSource'),
    leadCreatedDate: findCol(h, 'Lead_CreatedDate'),
    oppName: findCol(h, 'Opportunity_Name'),
    accountName: findCol(h, 'Account_Name'),
  };

  const perOpp = new Map(); // OpportunityId -> { mrr, quarter, subSource, name, company }
  for (let i = 1; i < sqlRows.length; i++) {
    const row = sqlRows[i];
    const ts = parseDate(row[cols.sqlChangeDate]);
    if (!inRange(ts, startTS, endTS)) continue;

    const oppId = row[cols.oppId];
    if (!oppId) continue;

    const leadCreatedTs = parseDate(row[cols.leadCreatedDate]);
    if (leadCreatedTs === null) continue;

    const subSource = mapLeadSourceToBucket(row[cols.leadSource]);
    const quarter = fyQuarterLabel(ts);
    const mrrVal = parseFloat(row[cols.mrr]) || 0;

    if (!perOpp.has(oppId)) {
      perOpp.set(oppId, {
        mrr: 0, quarter, subSource,
        name: (row[cols.oppName] || '').toString().trim() || oppId,
        company: (row[cols.accountName] || '').toString().trim(),
      });
    }
    perOpp.get(oppId).mrr += mrrVal; // multiple line items per opportunity
  }

  for (const [oppId, opp] of perOpp) {
    const key = `${opp.quarter}||${opp.subSource}`;
    if (!byRow.has(key)) byRow.set(key, { mrr: 0, cell: emptyCell() });
    const entry = byRow.get(key);
    entry.mrr += opp.mrr;
    addToCell(entry.cell, 0, false, { id: oppId, name: opp.name, company: opp.company, title: '' });
  }
  return byRow;
}

// The Leads tab's own report groups rows by Sub_Lead_Source_Category__c, but
// the IQL/MQL/SQL reports group by the STANDARD LeadSource field instead --
// a genuinely different axis, confirmed live against the actual IQL report
// (India Q1 FY2026: Inbound Lead=13, matching exactly). LeadSource values
// blank/'Inbound Lead'/'Intercom'/'Insent/ChatBot' all fold into "Inbound
// Leads" (matching the Leads tab's own bucket name); every other value
// (ABM, Growth Marketing, Factors Engaged, ...) is its own row.
const INBOUND_LEAD_SOURCE_VALUES = new Set(['', 'Inbound Lead', 'Intercom', 'Insent/ChatBot']);
function mapLeadSourceToBucket(leadSource) {
  const trimmed = (leadSource || '').toString().trim();
  return INBOUND_LEAD_SOURCE_VALUES.has(trimmed) ? 'Inbound Leads' : trimmed;
}

// Click-through modal's "Source" field: normally Source__c (the actual ad
// campaign name in this org), falling back to Utm_Campaign__c when blank.
// Google Ads leads are the one exception -- confirmed live, Source__c only
// holds the generic landing-page URL for these (e.g.
// "http://netcorecloud.com/lp/in/brand-1/"), never a campaign name, while
// Utm_Campaign__c has the real one -- so Google Ads leads use
// Utm_Campaign__c as the PRIMARY field instead, not just as a blank-fallback.
function pickSourceField(subLeadSource, sourceVal, utmCampaignVal) {
  const source = (sourceVal || '').toString().trim();
  const utmCampaign = (utmCampaignVal || '').toString().trim();
  const isGoogleAds = (subLeadSource || '').toString().trim() === 'Google Ads';
  return isGoogleAds ? (utmCampaign || source) : (source || utmCampaign);
}

// -- TAL / Non-TAL classification --------------------------------------------
// TAL/Non-TAL is a COMPANY-level verdict, decided once from that company's
// first-ever Ecomm lead touch, then applied to every lead from that company
// forever after -- confirmed with the user via a worked example: a company
// that gets its own Account created mid-funnel (e.g. meeting booked) stays
// Non-TAL for every one of its leads, including ones that arrive later, even
// though an Account now technically exists. Re-evaluating per lead would
// retroactively relabel marketing's own progress as if it were inbound-into-
// a-known-account, which is exactly backwards.
//
// The "Global Ecomm TAL" tab was rebuilt 2026-09-23 into a hand-curated
// ~2,000-account target list with a much wider column export (113 columns) --
// verified live against the sheet's header row that the two columns this
// logic actually needs, Account Name and Created Date, both survived the
// rebuild under those exact (renamed from the old Salesforce API names Name/
// CreatedDate) headers, alongside Marketing Region for the per-region account
// count. Every other new column (Account Priority, Potential MRR, Website
// Category, Account Owner, ...) is unused here -- this dashboard only needs
// company-name matching, the pre-existing-account date gate, and region.
//
// Company matching is done on a normalized Company name against the Accounts
// tab's Account Name column -- both are free-text-ish fields, so a plain trim/
// lowercase under-counts real matches. Confirmed live: a lead's
// Company = "Aditya Birla Fashion and Retail Ltd." failed to match the real
// Account "Aditya Birla Fashion and Retail Limited" (created 2022, genuinely
// before this lead's first touch) purely because "Ltd." != "Limited" -- this
// silently misclassified a true TAL company as Non-TAL. Beyond
// trim/lowercase/whitespace, this also folds "&" into "and" and strips common
// trailing legal-entity suffixes (Ltd/Limited/Pvt/Private/Inc/LLC/Corp/Co...),
// which is enough to fix that case. This is still a heuristic, not a
// guarantee -- genuinely different names (abbreviations, typos, a completely
// different legal entity for the same brand) won't match, so treat this as
// "catches the common case," not "catches every case."
// Periods are stripped before tokenizing (see below), so suffix tokens never
// carry a trailing "." -- listed here without one for that reason.
const COMPANY_SUFFIX_WORDS = new Set([
  'pvt', 'private', 'ltd', 'limited', 'inc', 'incorporated',
  'llc', 'llp', 'corp', 'corporation', 'co', 'company',
]);
function normalizeCompanyName(name) {
  let s = (name || '').toString().trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/&/g, ' and ');
  s = s.replace(/[.,()\-]/g, ' ');
  const tokens = s.split(/\s+/).filter(Boolean);
  while (tokens.length > 1 && COMPANY_SUFFIX_WORDS.has(tokens[tokens.length - 1])) {
    tokens.pop();
  }
  return tokens.join(' ');
}

// Company -> earliest known Account Created Date (if multiple Account rows
// somehow share a normalized name, the earliest one is what matters for "did
// an account already exist").
//
// Also indexes each Account under the text before " - ", because a real
// naming convention in this Accounts tab is "Brand - Legal Entity Name" (e.g.
// "Lorazzo - LRZ Innovations Pvt Ltd", "The Organic World - Sowparnika Retail
// Private Limited") while the matching Lead's Company field is just the bare
// brand ("Lorazzo") -- confirmed live for both examples above: the Account
// genuinely predates the lead's first touch, so without this the company was
// silently misclassified Non-TAL purely because the two name spellings didn't
// line up, not because it isn't a real known account.
function buildAccountCreatedMap(accountRows) {
  const map = new Map();
  if (accountRows.length < 2) return map;
  const h = accountRows[0];
  const nameCol = findCol(h, 'Account Name');
  const dateCol = findCol(h, 'Created Date');
  for (let i = 1; i < accountRows.length; i++) {
    const row = accountRows[i];
    const rawName = (row[nameCol] || '').toString();
    const ts = parseDate(row[dateCol]);
    if (ts === null) continue;

    const norm = normalizeCompanyName(rawName);
    if (norm && (!map.has(norm) || ts < map.get(norm))) map.set(norm, ts);

    if (rawName.includes(' - ')) {
      const brandNorm = normalizeCompanyName(rawName.split(' - ')[0]);
      if (brandNorm && (!map.has(brandNorm) || ts < map.get(brandNorm))) map.set(brandNorm, ts);
    }
  }
  return map;
}

// Region's known TAL account universe (count + click-through records) --
// feeds the funnel widget's "Total Accounts" stage, both the number and its
// click-to-see-accounts popup. Non-TAL has no equivalent concept: by
// definition a Non-TAL company has no matching Account on this list, so
// there's no account count/list to show for it. Only the handful of columns
// the Accounts popup actually displays are picked out of the sheet's 113 --
// see the TAL/Non-TAL classification comment above for why the rest (Account
// Owner, Website, ...) aren't needed here.
function getTalAccountsByRegion(accountRows, region) {
  if (accountRows.length < 2) return { count: 0, records: [] };
  const h = accountRows[0];
  const cols = {
    id: findCol(h, 'Account ID(18-digit)'),
    name: findCol(h, 'Account Name'),
    region: findCol(h, 'Marketing Region'),
    priority: findCol(h, 'Account Priority'),
    potentialMrr: findCol(h, 'Potential MRR'),
    industryVertical: findCol(h, 'Main Industry Vertical'),
  };
  const records = [];
  for (let i = 1; i < accountRows.length; i++) {
    const row = accountRows[i];
    if ((row[cols.region] || '').toString().trim() !== region) continue;
    records.push({
      id: (row[cols.id] || '').toString(),
      name: (row[cols.name] || '').toString(),
      priority: (row[cols.priority] || '').toString(),
      potentialMrr: (row[cols.potentialMrr] || '').toString(),
      industryVertical: (row[cols.industryVertical] || '').toString(),
    });
  }
  return { count: records.length, records };
}

// Company -> its first-ever lead CreatedDate, pooled across EVERY region's
// qualified-lead sheet and NOT restricted to the dashboard's selected date
// range -- the verdict must be based on the company's true first touch,
// independent of whatever window is currently being viewed. (Bounded by
// however far back the Leads sheets themselves go -- currently FY2026-04-01
// onward, per daily_sync.py's FY_START_DATE.)
function buildFirstTouchMap(leadRowsByRegion) {
  const map = new Map();
  for (const rows of leadRowsByRegion) {
    if (rows.length < 2) continue;
    const h = rows[0];
    const companyCol = findCol(h, 'Company');
    const dateCol = findCol(h, 'CreatedDate');
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      const norm = normalizeCompanyName(row[companyCol]);
      if (!norm) continue;
      const ts = parseDate(row[dateCol]);
      if (ts === null) continue;
      if (!map.has(norm) || ts < map.get(norm)) map.set(norm, ts);
    }
  }
  return map;
}

function buildTalVerdictMap(firstTouchMap, accountMap) {
  const verdicts = new Map();
  for (const [company, firstTouchTs] of firstTouchMap) {
    const accountTs = accountMap.get(company);
    verdicts.set(company, (accountTs !== undefined && accountTs < firstTouchTs) ? 'TAL' : 'Non-TAL');
  }
  return verdicts;
}

// Per-region breakdown of leads/IQL/MQL actually in the selected
// [startTS, endTS] window -- the verdict lookup itself is unaffected by the
// window (see buildFirstTouchMap above), only which rows get counted/listed
// is. `dateField` defaults to the lead's own CreatedDate but IQL/MQL windows
// on their own stage date instead (Meeting_Booked_Date__c /
// Meeting_Executed_Date__c) -- both sheets share the exact same Company/Id/
// Name/Title/Source columns as Leads (see sync_stage_for_region), so the same
// function covers all three stages.
function computeTalBreakdown(rows, startTS, endTS, verdictMap, dateField = 'CreatedDate') {
  const result = { talCount: 0, nonTalCount: 0, talRecords: [], nonTalRecords: [] };
  if (rows.length < 2) return result;

  const h = rows[0];
  const cols = {
    createdDate: findCol(h, dateField),
    id: findCol(h, 'Id'),
    name: findCol(h, 'Name'),
    company: findCol(h, 'Company'),
    title: findCol(h, 'Title'),
    source: findCol(h, 'Source__c'),
    utmCampaign: findCol(h, 'Utm_Campaign__c'),
    subLeadSource: findCol(h, 'Sub_Lead_Source_Category__c'),
  };

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const ts = parseDate(row[cols.createdDate]);
    if (!inRange(ts, startTS, endTS)) continue;

    const norm = normalizeCompanyName(row[cols.company]);
    // No company name / no lead-history match at all -> no known prior
    // account, so Non-TAL is the safe/correct default.
    const verdict = verdictMap.get(norm) || 'Non-TAL';

    const record = {
      id: row[cols.id] || '',
      name: (row[cols.name] || '').toString().trim() || row[cols.id] || '(no name)',
      company: (row[cols.company] || '').toString().trim(),
      title: (row[cols.title] || '').toString().trim(),
      source: pickSourceField(row[cols.subLeadSource], row[cols.source], row[cols.utmCampaign]),
    };

    if (verdict === 'TAL') { result.talCount += 1; result.talRecords.push(record); }
    else { result.nonTalCount += 1; result.nonTalRecords.push(record); }
  }
  return result;
}

// SQL/MRR's TAL/Non-TAL split -- same verdict map (still keyed by company
// name), but SQL is OpportunityLineItem rows, not Lead rows: no bare
// "Company" field, Account_Name is the equivalent (and normalizes/matches the
// Accounts tab's Name column exactly the same way), windowed by
// SQL_Change_Date__c, and deduped by OpportunityId first -- multiple product
// line items on the same deal must count as one opportunity (and its MRR
// summed once), same rule buildSqlStage/sumSqlLineItems already follow.
function computeSqlTalBreakdown(sqlRows, startTS, endTS, verdictMap) {
  const result = { talCount: 0, nonTalCount: 0, talRecords: [], nonTalRecords: [], talMrr: 0, nonTalMrr: 0 };
  if (sqlRows.length < 2) return result;

  const h = sqlRows[0];
  const cols = {
    date: findCol(h, 'SQL_Change_Date__c'),
    oppId: findCol(h, 'OpportunityId'),
    oppName: findCol(h, 'Opportunity_Name'),
    accountName: findCol(h, 'Account_Name'),
    mrr: findCol(h, 'Product_Amount_MRR__c'),
  };

  const perOpp = new Map(); // OpportunityId -> { name, company, mrr }
  for (let i = 1; i < sqlRows.length; i++) {
    const row = sqlRows[i];
    const ts = parseDate(row[cols.date]);
    if (!inRange(ts, startTS, endTS)) continue;

    const oppId = row[cols.oppId];
    if (!oppId) continue;

    if (!perOpp.has(oppId)) {
      perOpp.set(oppId, {
        name: (row[cols.oppName] || '').toString().trim() || oppId,
        company: (row[cols.accountName] || '').toString().trim(),
        mrr: 0,
      });
    }
    perOpp.get(oppId).mrr += parseFloat(row[cols.mrr]) || 0;
  }

  for (const [oppId, opp] of perOpp) {
    const norm = normalizeCompanyName(opp.company);
    const verdict = verdictMap.get(norm) || 'Non-TAL';
    const record = { id: oppId, name: opp.name, company: opp.company, title: '', source: '' };
    if (verdict === 'TAL') {
      result.talCount += 1;
      result.talMrr += opp.mrr;
      result.talRecords.push(record);
    } else {
      result.nonTalCount += 1;
      result.nonTalMrr += opp.mrr;
      result.nonTalRecords.push(record);
    }
  }
  return result;
}

// Leads tab IQL/MQL columns: same idea as computeSqlByRow below, but these
// are still plain Lead-object sheets (IQL/MQL sync fetches the same Lead
// fields as Leads, just windowed on a different date field) -- no
// OpportunityId trace-back needed, LeadSource/records are right there on
// each row already. Both inclusion AND the bucket's quarter come from that
// STAGE's own natural date field (Meeting_Booked_Date__c /
// Meeting_Executed_Date__c) -- matching the report's own quarter axis
// exactly. (Deliberately NOT the lead's CreatedDate: confirmed live, India
// IQL Q1 FY2026 ABM is 4 by CreatedDate but 5 by Meeting_Booked_Date__c, and
// the real report shows 5 -- a lead's CreatedDate and its Meeting Booked/
// Executed Date can fall in different quarters.)
function computeStageCountByRow(stageRows, dateFieldName, startTS, endTS) {
  const byRow = new Map(); // `${quarter}||${subSource}` -> cell
  if (stageRows.length < 2) return byRow;

  const h = stageRows[0];
  const cols = {
    dateField: findCol(h, dateFieldName),
    leadSource: findCol(h, 'LeadSource'),
    ndl: findCol(h, 'NDL__c'),
    id: findCol(h, 'Id'),
    name: findCol(h, 'Name'),
    company: findCol(h, 'Company'),
    title: findCol(h, 'Title'),
    source: findCol(h, 'Source__c'),
    utmCampaign: findCol(h, 'Utm_Campaign__c'),
    subLeadSource: findCol(h, 'Sub_Lead_Source_Category__c'),
  };

  for (let i = 1; i < stageRows.length; i++) {
    const row = stageRows[i];
    const ts = parseDate(row[cols.dateField]);
    if (!inRange(ts, startTS, endTS)) continue;

    const subSource = mapLeadSourceToBucket(row[cols.leadSource]);
    const quarter = fyQuarterLabel(ts);
    const isNdl = (row[cols.ndl] || '').toString().trim().toLowerCase() === 'true';

    const key = `${quarter}||${subSource}`;
    if (!byRow.has(key)) byRow.set(key, emptyCell());
    addToCell(byRow.get(key), 0, isNdl, {
      id: row[cols.id] || '',
      name: (row[cols.name] || '').toString().trim() || row[cols.id] || '(no name)',
      company: (row[cols.company] || '').toString().trim(),
      source: pickSourceField(row[cols.subLeadSource], row[cols.source], row[cols.utmCampaign]),
      title: (row[cols.title] || '').toString().trim(),
    });
  }
  return byRow;
}

// Trends-chart-only breakdown by Sub Lead Source Category, independent of a
// stage's own pivot-table row dimension (IQL pivots by Lead Source, MQL by
// Owner Team -- but per user request, their TRENDS chart should show the same
// "where did this come from" differentiation the Leads chart already has,
// not repeat the pivot table's own axis). Same Growth Marketing LeadSource
// reroute rule as buildStage's own Sub Lead Source grouping, for the same
// reason (Growth Marketing leads don't reliably carry a Sub Lead Source
// Category value).
function computeSubSourceTrendChart(rows, dateFieldName, startTS, endTS) {
  if (rows.length < 2) return { chart: [], subSourceOrder: [] };
  const h = rows[0];
  const cols = {
    dateField: findCol(h, dateFieldName),
    subLeadSource: findCol(h, 'Sub_Lead_Source_Category__c'),
    leadSource: findCol(h, 'LeadSource'),
  };
  const byQuarterSub = new Map();
  const subTotals = new Map();
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const ts = parseDate(row[cols.dateField]);
    if (!inRange(ts, startTS, endTS)) continue;
    const isGrowthMarketingLead = (row[cols.leadSource] || '').toString().trim() === 'Growth Marketing';
    const subSource = isGrowthMarketingLead
      ? 'Growth Marketing'
      : (row[cols.subLeadSource] || '').toString().trim() || 'Inbound Leads';
    const quarter = fyQuarterLabel(ts);
    if (!byQuarterSub.has(quarter)) byQuarterSub.set(quarter, new Map());
    const qMap = byQuarterSub.get(quarter);
    qMap.set(subSource, (qMap.get(subSource) || 0) + 1);
    subTotals.set(subSource, (subTotals.get(subSource) || 0) + 1);
  }
  const subSourceOrder = [...subTotals.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
  const quarters = [...byQuarterSub.keys()].sort((a, b) => fyQuarterSort(a) - fyQuarterSort(b));
  const chart = quarters.map(quarter => ({
    quarter,
    bars: subSourceOrder
      .map(subSource => ({ subSource, count: byQuarterSub.get(quarter).get(subSource) || 0 }))
      .filter(b => b.count > 0),
  }));
  return { chart, subSourceOrder };
}

// A bucket (quarter + Sub Lead Source) can have real IQL/MQL/SQL data with
// ZERO rows in the Leads sheet itself (e.g. a Sub Lead Source Category that
// only ever shows up on meetings/opportunities, never on a fresh lead --
// confirmed live: India's MQL sheet has 'Email Marketing' and 'First party
// webinar' categories that don't exist anywhere in its Leads sheet). Without
// this, such buckets would be silently dropped from the table entirely even
// though their IQL/MQL/SQL counts are real -- this adds a Leads=0 row for
// any bucket seen in the given maps but missing from the pivot already.
// Must run BEFORE the injectStageCountColumn/injectMrrColumn calls below,
// so the newly-added rows are present to receive their cell values.
//
// Restricted to quarters inside the currently selected [startTS, endTS]
// window -- SQL's own fixed prior-FY window can trace an opportunity back to
// a lead created well before the dashboard's selected range (e.g. Q3/Q4
// FY2025 while viewing Q1/Q2 FY2026), and those are out of scope for now.
// This isn't a hardcoded quarter list -- it tracks whatever range is
// selected, so widening the dashboard's date picker later naturally admits
// more quarters without a code change.
// Drops any bucket whose quarter falls outside [startTS, endTS] -- applied to
// the IQL/MQL/SQL byRow maps BEFORE both mergeExtraBuckets and the inject*
// calls, so an out-of-range quarter (e.g. SQL tracing back to a lead created
// before the dashboard's selected window) is excluded from the grand totals
// too, not just hidden as a row -- otherwise the footer would show money/
// counts that don't correspond to anything visible in the table.
function filterMapToQuarterRange(map, startTS, endTS) {
  const minQ = fyQuarterSort(fyQuarterLabel(startTS));
  const maxQ = fyQuarterSort(fyQuarterLabel(endTS));
  const filtered = new Map();
  for (const [key, value] of map) {
    const quarter = key.slice(0, key.indexOf('||'));
    const q = fyQuarterSort(quarter);
    if (q >= minQ && q <= maxQ) filtered.set(key, value);
  }
  return filtered;
}

function mergeExtraBuckets(stageResult, extraByRowMaps, startTS, endTS) {
  const { pivot, subSourceOrder } = stageResult;
  const seenKeys = new Set(pivot.rows.map(r => `${r.quarter}||${r.subSource}`));
  const minQ = fyQuarterSort(fyQuarterLabel(startTS));
  const maxQ = fyQuarterSort(fyQuarterLabel(endTS));

  for (const map of extraByRowMaps) {
    for (const key of map.keys()) {
      if (seenKeys.has(key)) continue;
      const sep = key.indexOf('||');
      const quarter = key.slice(0, sep);
      const q = fyQuarterSort(quarter);
      if (q < minQ || q > maxQ) continue;
      seenKeys.add(key);
      const subSource = key.slice(sep + 2);
      pivot.rows.push({
        quarter, subSource,
        cells: pivot.statusColumns.map(() => emptyCell()),
        rowTotal: emptyCell(),
      });
      if (!subSourceOrder.includes(subSource)) subSourceOrder.push(subSource);
    }
  }

  pivot.rows.sort((a, b) =>
    fyQuarterSort(a.quarter) - fyQuarterSort(b.quarter)
    || subSourceOrder.indexOf(a.subSource) - subSourceOrder.indexOf(b.subSource)
  );
}

// Overwrites an existing Leads-tab status column's cells wholesale with
// counts computed from a different sheet entirely (the IQL or MQL sheet) --
// unlike injectMrrColumn, this replaces a column that's already in
// statusColumns rather than splicing in a new one.
function injectStageCountColumn(pivot, columnLabel, countByRow) {
  const idx = pivot.statusColumns.findIndex(c => c.label === columnLabel);
  if (idx === -1) return;

  pivot.rows.forEach(row => {
    row.cells[idx] = countByRow.get(`${row.quarter}||${row.subSource}`) || emptyCell();
  });

  const grand = emptyCell();
  for (const cell of countByRow.values()) {
    grand.count += cell.count;
    grand.ndl += cell.ndl;
    // Deliberately no records on the grand total -- same convention as every
    // other column/grand total cell (only per-bucket cells carry records).
  }
  pivot.columnTotals[idx] = grand;
}

// Splices an "MRR" pseudo-column into an already-built Leads-tab pivot,
// positioned right after "Converted (SQL)". Deliberately NOT folded into
// rowTotal/columnTotals/grandTotal -- those represent lead counts, and MRR is
// a dollar amount, so adding it in would silently corrupt the Total column.
function injectMrrColumn(pivot, sqlByRow) {
  const convertedIdx = pivot.statusColumns.findIndex(c => c.value === 'Converted (SQL)');
  const insertAt = convertedIdx === -1 ? pivot.statusColumns.length : convertedIdx + 1;

  pivot.statusColumns.splice(insertAt, 0, { value: '__mrr__', label: 'MRR', isMrr: true });
  pivot.rows.forEach(row => {
    const entry = sqlByRow.get(`${row.quarter}||${row.subSource}`);
    row.cells.splice(insertAt, 0, { mrr: entry ? entry.mrr : 0, records: [] });
  });
  let grandMrr = 0;
  for (const { mrr } of sqlByRow.values()) grandMrr += mrr;
  pivot.columnTotals.splice(insertAt, 0, { mrr: grandMrr, records: [] });
}

// -- SQL stage: OpportunityLineItem, report type "Opportunities with
// Products". Genuinely different shape from Leads/IQL/MQL: no Lead Status
// cross-tab (6 plain metric columns instead), and a 3-level row hierarchy
// (Quarter -> Opportunity Source -> Opportunity Sub Source) with a subtotal
// row after each Source group AND after each Quarter group, ending in one
// grand Total row. Two of the six metrics (Factors Engagement Score, Factors
// SDR Tracker) live on the Account and are duplicated across every line item
// of the same Opportunity -- they must be deduped by OpportunityId before
// summing, or they'd be counted once per product instead of once per deal
// (verified: summing raw gave 318 vs the report's 123; deduping by
// Opportunity gave exactly 123).
const SQL_SOURCE_ORDER = [
  'ABM', 'Growth Marketing', 'Inbound Lead', 'SDR Generated', 'Sales Generated',
  'Partner Generated', 'ABM Safal Imperia', 'Event', 'LinkedIn Sales Navigator',
  'US ABM', 'Intercom', 'Insent', 'US SEM', 'BDR Generated', 'Digital Agency',
  'Partner Co-Marketing', 'Field Campaign', 'Agentic CMO', 'Inbound SDR',
  'Digital', 'Factors Engaged', 'Influ 2 Engaged',
];
const SQL_SUBSOURCE_ORDER = [
  'Website / SEO', 'Webinar', 'Podcast', 'Industry Event', 'Netcore organized Event / Workshop',
  'Offline Event', 'Paid Advertising', 'Remarketing', 'Free Social Media Marketing',
  'Paid Social Media Advertising', 'Email Marketing', '3rd Party Events', 'Netcore Events',
  'Social Media Marketing', 'Partner Provided', 'Influencer / Analyst Generated',
  'Search Marketing', 'Referral', 'Blog / Blog Subscribers', 'Google Ads', 'Hansel Website',
  'Lead Gen Partner/Agency', 'Start-up Lp', 'ABM', 'Chatbot', 'Recotap Demo', 'Recotap Download',
  'Rollworks Demo', 'Rollworks Download', 'Webinar Attended', 'Webinar Non-Attendee',
  'Insent Chat', 'LinkedIn Demo', 'LinkedIn Download', 'Content Syndication Demo',
  'Content Syndication Download', 'Influ2 Download', 'Influ2 Demo', 'P&A Partner Event India',
  'P&A Partner Event EM', 'Webinar Demo', 'Email Demo', 'Seamless.AI', 'Direct Mailer',
  'Pathfactory Demo', 'Incoming Call', 'UNBXD India', 'Income Email', 'Google Natural Search',
  'Bing Natural Search', 'CRS', 'EmailDojo', 'WhatsApp', 'BDR Generated',
  'Outsourced agency (Penny Backer)', 'Partner Supported', 'CSM', 'GCP supported',
  'P&A Partner Event Latam', 'GCP Generated', 'MGS', 'Digital Agency', 'Events (GCP)',
  'Events', 'MDR', 'SDR', 'Facebook',
];
const SQL_SOURCE_RANK = new Map(SQL_SOURCE_ORDER.map((v, i) => [v, i]));
const SQL_SUBSOURCE_RANK = new Map(SQL_SUBSOURCE_ORDER.map((v, i) => [v, i]));

function emptySqlMetrics() {
  return { engagementScore: 0, mrr: 0, opportunityCount: 0, sdrTracker: 0, arr: 0, recordCount: 0 };
}

// Sums a set of line items, deduping the Account-level fields by Opportunity.
function sumSqlLineItems(items) {
  const m = emptySqlMetrics();
  const seenOpp = new Map(); // OpportunityId -> {engagementScore, sdrTracker}
  for (const item of items) {
    m.recordCount += 1;
    m.mrr += item.mrr;
    m.arr += item.arr;
    if (!seenOpp.has(item.oppId)) seenOpp.set(item.oppId, { engagementScore: item.engagementScore, sdrTracker: item.sdrTracker });
  }
  m.opportunityCount = seenOpp.size;
  for (const { engagementScore, sdrTracker } of seenOpp.values()) {
    m.engagementScore += engagementScore;
    if (sdrTracker) m.sdrTracker += 1;
  }
  return m;
}

function emptySqlStageResult(regionCfg) {
  return {
    totalRecords: 0, chartMode: 'breakdown', dateAxisLabel: 'SQL Change Date',
    chartInnerLabel: 'Opportunity Sub Source',
    kpiKeys: regionCfg.kpiKeys, fixedDateRange: regionCfg.fixedDateRange || null, subSourceOrder: [], chart: [],
    mrrTrend: [], mrrChart: [],
    table: { columns: SQL_METRIC_COLUMNS, rows: [], grandTotal: emptySqlMetrics() },
  };
}

const SQL_METRIC_COLUMNS = [
  { key: 'engagementScore', label: 'Sum of Factors Engagement Score' },
  { key: 'mrr', label: 'Sum of Product Amount(MRR)' },
  { key: 'opportunityCount', label: 'Sum of Opportunity Count' },
  { key: 'sdrTracker', label: 'Sum of Factors SDR Tracker' },
  { key: 'arr', label: 'Sum of Product Amount(ARR)' },
  { key: 'recordCount', label: 'Record Count' },
];

function buildSqlStage(rows, startTS, endTS, regionCfg) {
  if (rows.length < 2) return emptySqlStageResult(regionCfg);

  const h = rows[0] || [];
  const cols = {
    date: findCol(h, 'SQL_Change_Date__c'),
    oppId: findCol(h, 'OpportunityId'),
    source: findCol(h, 'Opportunity_Source__c'),
    subSource: findCol(h, 'Opportunity_Sub_Source__c'),
    mrr: findCol(h, 'Product_Amount_MRR__c'),
    arr: findCol(h, 'Product_Amount_ARR__c'),
    engagementScore: findCol(h, 'Factors_Engagement_Score__c'),
    sdrTracker: findCol(h, 'Factors_SDR_Tracker__c'),
  };

  const items = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const ts = parseDate(row[cols.date]);
    if (!inRange(ts, startTS, endTS)) continue;
    items.push({
      quarter: fyQuarterLabel(ts),
      source: (row[cols.source] || '').toString().trim() || '-',
      subSource: (row[cols.subSource] || '').toString().trim() || '-',
      oppId: row[cols.oppId],
      mrr: parseFloat(row[cols.mrr]) || 0,
      arr: parseFloat(row[cols.arr]) || 0,
      engagementScore: parseFloat(row[cols.engagementScore]) || 0,
      sdrTracker: (row[cols.sdrTracker] || '').toString().trim().toLowerCase() === 'true',
    });
  }

  if (!items.length) return emptySqlStageResult(regionCfg);

  const subSourceOrder = [...new Set(items.map(i => i.subSource))]
    .sort((a, b) => (SQL_SUBSOURCE_RANK.get(a) ?? 999) - (SQL_SUBSOURCE_RANK.get(b) ?? 999));
  // The bar metric itself differs by region: India's chart is "Sum of
  // Opportunity Count" (distinct opportunities); SEA's is "Sum of Product
  // Amount(MRR)" -- confirmed against each report's own axis label and values
  // (SEA: ABM/WhatsApp bar = 211,575 = its MRR sum, not its opportunity count
  // of 1).
  const barValue = (subItems) => regionCfg.chartMetric === 'mrr'
    ? subItems.reduce((sum, i) => sum + i.mrr, 0)
    : new Set(subItems.map(i => i.oppId)).size;

  // Table: Quarter -> Source -> SubSource, three levels, subtotal after each
  // Source and after each Quarter, one grand Total row at the very end.
  const byQuarter = new Map();
  for (const item of items) {
    if (!byQuarter.has(item.quarter)) byQuarter.set(item.quarter, []);
    byQuarter.get(item.quarter).push(item);
  }
  const quarters = [...byQuarter.keys()].sort((a, b) => fyQuarterSort(a) - fyQuarterSort(b));

  // Trends-tab chart -- Quarter -> Opportunity Sub Source breakdown, same
  // shape as the Lead/IQL/MQL trend charts (quarter on the x-axis, a colored
  // bar per Sub Source), so SQL's Trends tab reads consistently with the
  // other three stages instead of the report's own top chart (Source ->
  // Sub Source with no time axis at all, which is what this used to render).
  const chart = quarters.map(quarter => {
    const quarterItems = byQuarter.get(quarter);
    const bySub = new Map();
    for (const item of quarterItems) {
      if (!bySub.has(item.subSource)) bySub.set(item.subSource, []);
      bySub.get(item.subSource).push(item);
    }
    return {
      quarter,
      bars: [...bySub.entries()]
        .sort((a, b) => (SQL_SUBSOURCE_RANK.get(a[0]) ?? 999) - (SQL_SUBSOURCE_RANK.get(b[0]) ?? 999))
        .map(([subSource, subItems]) => ({ subSource, count: barValue(subItems) })),
    };
  });

  const tableRows = [];
  for (const quarter of quarters) {
    const quarterItems = byQuarter.get(quarter);
    const bySource = new Map();
    for (const item of quarterItems) {
      if (!bySource.has(item.source)) bySource.set(item.source, []);
      bySource.get(item.source).push(item);
    }
    const sources = [...bySource.keys()].sort((a, b) => (SQL_SOURCE_RANK.get(a) ?? 999) - (SQL_SOURCE_RANK.get(b) ?? 999));

    let quarterRowSpan = 0;
    const quarterRowsStart = tableRows.length;

    for (const source of sources) {
      const sourceItems = bySource.get(source);
      const bySub = new Map();
      for (const item of sourceItems) {
        if (!bySub.has(item.subSource)) bySub.set(item.subSource, []);
        bySub.get(item.subSource).push(item);
      }
      const subSources = [...bySub.keys()].sort((a, b) => (SQL_SUBSOURCE_RANK.get(a) ?? 999) - (SQL_SUBSOURCE_RANK.get(b) ?? 999));

      const sourceRowsStart = tableRows.length;
      for (const subSource of subSources) {
        tableRows.push({ type: 'data', quarter, source, subSource, metrics: sumSqlLineItems(bySub.get(subSource)) });
      }
      tableRows.push({ type: 'sourceSubtotal', quarter, source, subSource: 'Subtotal', metrics: sumSqlLineItems(sourceItems) });
      const sourceRowSpan = tableRows.length - sourceRowsStart;
      tableRows[sourceRowsStart].sourceRowSpan = sourceRowSpan;
    }
    tableRows.push({ type: 'quarterSubtotal', quarter, source: 'Subtotal', subSource: '', metrics: sumSqlLineItems(quarterItems) });
    quarterRowSpan = tableRows.length - quarterRowsStart;
    tableRows[quarterRowsStart].quarterRowSpan = quarterRowSpan;
  }

  // MRR trend -- one point per quarter (Sum of Product Amount(MRR) across
  // every Source/SubSource for that quarter), for the Trends tab's MRR chart.
  const mrrTrend = quarters.map(quarter => ({ quarter, mrr: sumSqlLineItems(byQuarter.get(quarter)).mrr }));

  // MRR breakdown chart -- same differentiation the main chart above already
  // shows (Opportunity Sub Source), just summing dollars instead of counting
  // opportunities, per user request for the same "where did this come from"
  // view on the MRR trend too.
  const mrrChart = quarters.map(quarter => {
    const quarterItems = byQuarter.get(quarter);
    const bySub = new Map();
    for (const item of quarterItems) bySub.set(item.subSource, (bySub.get(item.subSource) || 0) + item.mrr);
    const bars = [...bySub.entries()]
      .sort((a, b) => (SQL_SUBSOURCE_RANK.get(a[0]) ?? 999) - (SQL_SUBSOURCE_RANK.get(b[0]) ?? 999))
      .filter(([, mrr]) => mrr > 0)
      .map(([subSource, mrr]) => ({ subSource, count: mrr }));
    return { quarter, bars };
  });

  return {
    totalRecords: items.length,
    chartMode: 'breakdown',
    dateAxisLabel: 'SQL Change Date',
    chartInnerLabel: 'Opportunity Sub Source',
    kpiKeys: regionCfg.kpiKeys,
    fixedDateRange: regionCfg.fixedDateRange || null,
    subSourceOrder,
    chart,
    mrrTrend,
    mrrChart,
    table: { columns: SQL_METRIC_COLUMNS, rows: tableRows, grandTotal: sumSqlLineItems(items) },
  };
}

// -- DIMI SQL stage: OpportunityLineItem, report "Opportunities with
// Products" -- same report TYPE as Ecomm's SQL, but a different row
// hierarchy (Quarter -> Opportunity Source -> Opportunity Owner Team,
// confirmed against the "DiMi SQLs - Quarterly Report" screenshot's columns:
// Challengers/Hunter/KAM/Team X) and a smaller metric set (no Factors
// Engagement Score/SDR Tracker/ARR in that report -- just MRR, Opportunity
// Count, Record Count).
const DIMI_SQL_METRIC_COLUMNS = [
  { key: 'mrr', label: 'Sum of Product Amount(MRR)' },
  { key: 'opportunityCount', label: 'Sum of Opportunity Count' },
  { key: 'recordCount', label: 'Record Count' },
];

function emptyDimiSqlMetrics() {
  return { mrr: 0, opportunityCount: 0, recordCount: 0 };
}

function sumDimiSqlLineItems(items) {
  const m = emptyDimiSqlMetrics();
  const seenOpp = new Set();
  for (const item of items) {
    m.recordCount += 1;
    m.mrr += item.mrr;
    seenOpp.add(item.oppId);
  }
  m.opportunityCount = seenOpp.size;
  return m;
}

// One record per distinct Opportunity (line items collapsed, their MRR summed)
// so the click-through popup lists opportunities -- matching the cell's
// "Opportunity Count" and summing to its MRR. id is the OpportunityId so the
// card links straight to the Salesforce Opportunity record.
function dimiOppRecords(items) {
  const byOpp = new Map();
  for (const item of items) {
    if (!byOpp.has(item.oppId)) {
      byOpp.set(item.oppId, {
        id: item.oppId,
        name: item.oppName || '(unnamed opportunity)',
        company: item.accountName,
        source: item.source,
        team: item.subSource,
        marginType: item.marginType,
        mrr: 0,
      });
    }
    byOpp.get(item.oppId).mrr += item.mrr;
  }
  return [...byOpp.values()];
}

function emptyDimiSqlStageResult(regionCfg) {
  return {
    totalRecords: 0, chartMode: 'breakdown', dateAxisLabel: 'SQL Change Date',
    chartInnerLabel: 'Opportunity Owner Team',
    kpiKeys: regionCfg.kpiKeys, fixedDateRange: regionCfg.fixedDateRange || null, subSourceOrder: [], chart: [],
    mrrTrend: [], mrrChart: [],
    table: { columns: DIMI_SQL_METRIC_COLUMNS, rows: [], grandTotal: emptyDimiSqlMetrics() },
  };
}

function buildDimiSqlStage(rows, startTS, endTS, regionCfg) {
  if (rows.length < 2) return emptyDimiSqlStageResult(regionCfg);

  const h = rows[0] || [];
  const cols = {
    date: findCol(h, 'SQL_Change_Date__c'),
    oppId: findCol(h, 'OpportunityId'),
    source: findCol(h, 'Opportunity_Source__c'),
    subSource: findCol(h, 'Owner_Team__c'),
    mrr: findCol(h, 'Product_Amount_MRR__c'),
    oppName: findCol(h, 'Opportunity_Name'),
    accountName: findCol(h, 'Account_Name'),
    marginType: findCol(h, 'Margin_Type_New__c'),
  };

  const items = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const ts = parseDate(row[cols.date]);
    if (!inRange(ts, startTS, endTS)) continue;
    items.push({
      quarter: fyQuarterLabel(ts),
      source: (row[cols.source] || '').toString().trim() || '-',
      subSource: (row[cols.subSource] || '').toString().trim() || '-',
      oppId: row[cols.oppId],
      mrr: parseFloat(row[cols.mrr]) || 0,
      oppName: (row[cols.oppName] || '').toString().trim(),
      accountName: (row[cols.accountName] || '').toString().trim(),
      marginType: (row[cols.marginType] || '').toString().trim(),
    });
  }

  if (!items.length) return emptyDimiSqlStageResult(regionCfg);

  const subSourceOrder = [...new Set(items.map(i => i.subSource))].sort((a, b) => a.localeCompare(b));
  const barValue = (subItems) => regionCfg.chartMetric === 'mrr'
    ? subItems.reduce((sum, i) => sum + i.mrr, 0)
    : new Set(subItems.map(i => i.oppId)).size;

  const byQuarter = new Map();
  for (const item of items) {
    if (!byQuarter.has(item.quarter)) byQuarter.set(item.quarter, []);
    byQuarter.get(item.quarter).push(item);
  }
  const quarters = [...byQuarter.keys()].sort((a, b) => fyQuarterSort(a) - fyQuarterSort(b));

  const chart = quarters.map(quarter => {
    const quarterItems = byQuarter.get(quarter);
    const bySub = new Map();
    for (const item of quarterItems) {
      if (!bySub.has(item.subSource)) bySub.set(item.subSource, []);
      bySub.get(item.subSource).push(item);
    }
    return {
      quarter,
      bars: [...bySub.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([subSource, subItems]) => ({ subSource, count: barValue(subItems) })),
    };
  });

  const tableRows = [];
  for (const quarter of quarters) {
    const quarterItems = byQuarter.get(quarter);
    const bySource = new Map();
    for (const item of quarterItems) {
      if (!bySource.has(item.source)) bySource.set(item.source, []);
      bySource.get(item.source).push(item);
    }
    const sources = [...bySource.keys()].sort((a, b) => (SQL_SOURCE_RANK.get(a) ?? 999) - (SQL_SOURCE_RANK.get(b) ?? 999));

    const quarterRowsStart = tableRows.length;
    for (const source of sources) {
      const sourceItems = bySource.get(source);
      const bySub = new Map();
      for (const item of sourceItems) {
        if (!bySub.has(item.subSource)) bySub.set(item.subSource, []);
        bySub.get(item.subSource).push(item);
      }
      const subSources = [...bySub.keys()].sort((a, b) => a.localeCompare(b));

      const sourceRowsStart = tableRows.length;
      for (const subSource of subSources) {
        const subItems = bySub.get(subSource);
        tableRows.push({ type: 'data', quarter, source, subSource, metrics: sumDimiSqlLineItems(subItems), records: dimiOppRecords(subItems) });
      }
      tableRows.push({ type: 'sourceSubtotal', quarter, source, subSource: 'Subtotal', metrics: sumDimiSqlLineItems(sourceItems), records: dimiOppRecords(sourceItems) });
      const sourceRowSpan = tableRows.length - sourceRowsStart;
      tableRows[sourceRowsStart].sourceRowSpan = sourceRowSpan;
    }
    tableRows.push({ type: 'quarterSubtotal', quarter, source: 'Subtotal', subSource: '', metrics: sumDimiSqlLineItems(quarterItems), records: dimiOppRecords(quarterItems) });
    const quarterRowSpan = tableRows.length - quarterRowsStart;
    tableRows[quarterRowsStart].quarterRowSpan = quarterRowSpan;
  }

  const mrrTrend = quarters.map(quarter => ({ quarter, mrr: sumDimiSqlLineItems(byQuarter.get(quarter)).mrr }));
  const mrrChart = quarters.map(quarter => {
    const quarterItems = byQuarter.get(quarter);
    const bySub = new Map();
    for (const item of quarterItems) bySub.set(item.subSource, (bySub.get(item.subSource) || 0) + item.mrr);
    const bars = [...bySub.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .filter(([, mrr]) => mrr > 0)
      .map(([subSource, mrr]) => ({ subSource, count: mrr }));
    return { quarter, bars };
  });

  return {
    totalRecords: items.length,
    chartMode: 'breakdown',
    dateAxisLabel: 'SQL Change Date',
    chartInnerLabel: 'Opportunity Owner Team',
    kpiKeys: regionCfg.kpiKeys,
    fixedDateRange: regionCfg.fixedDateRange || null,
    subSourceOrder,
    chart,
    mrrTrend,
    mrrChart,
    table: { columns: DIMI_SQL_METRIC_COLUMNS, rows: tableRows, grandTotal: sumDimiSqlLineItems(items), grandTotalRecords: dimiOppRecords(items) },
  };
}

const DIMI_SQL_REGION_CONFIG = {
  India: { kpiKeys: ['recordCount', 'opportunityCount', 'mrr'], chartMetric: 'opportunityCount' },
  SEA: { kpiKeys: ['recordCount', 'opportunityCount', 'mrr'], chartMetric: 'opportunityCount' },
  MEA: { kpiKeys: ['recordCount', 'opportunityCount', 'mrr'], chartMetric: 'opportunityCount' },
};

export default async function handler(req, res) {
  try {
    // Pod access is enforced server-side here, not just by hiding dropdown
    // options in the browser -- an authenticated user may only read pods they're
    // assigned (super_admins may read any). Without this, anyone could curl
    // another pod's data directly.
    const pod = (req.query && req.query.pod) || 'ecomm';
    const authUser = await getUserFromReq(req);
    if (!authUser) return res.status(401).json({ error: 'Not authenticated' });
    if (authUser.role !== 'super_admin' && !(authUser.pods || []).includes(pod)) {
      return res.status(403).json({ error: 'You do not have access to this pod.' });
    }

    const startDate = (req.query && req.query.startDate) || '2026-04-01';
    const endDate = (req.query && req.query.endDate) || new Date().toISOString().slice(0, 10);
    const startTS = dayTS(startDate);
    const endTS = dayTS(endDate);

    const auth = new google.auth.GoogleAuth({
      credentials: {
        client_email: process.env.GOOGLE_CLIENT_EMAIL,
        private_key: (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
      },
      scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
    });
    const client = await auth.getClient();
    const sheets = google.sheets({ version: 'v4', auth: client });
    const sheetId = process.env.CLG_SHEET_ID;

    const STAGE_KEYS = ['lead', 'iql', 'mql', 'sql'];
    const regionSheets = pod === 'bfsi' ? BFSI_REGION_SHEETS : REGION_SHEETS;

    const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId, fields: 'sheets.properties.title' });
    const existingTabs = new Set((meta.data.sheets || []).map(s => s.properties.title));

    if (pod === 'bfsi') {
      const bfsiTabNames = Object.values(BFSI_REGION_SHEETS);
      const rangesToFetch = bfsiTabNames.filter(name => existingTabs.has(name));

      const batch = rangesToFetch.length
        ? await sheets.spreadsheets.values.batchGet({
          spreadsheetId: sheetId,
          ranges: rangesToFetch,
          valueRenderOption: 'UNFORMATTED_VALUE',
        })
        : { data: { valueRanges: [] } };
      const rowsByRange = new Map(rangesToFetch.map((name, i) => [name, batch.data.valueRanges[i].values || []]));
      const getTabRows = (name) => rowsByRange.get(name) || [];

      const result = {};
      for (const [region, sheetName] of Object.entries(BFSI_REGION_SHEETS)) {
        const allRows = getTabRows(sheetName);
        result[region] = {};

        for (const stageKey of STAGE_KEYS) {
          if (stageKey === 'sql') {
            const filteredRows = filterBfsiRows(allRows, 'sql');
            const cfg = { ...getStageConfig(region, 'iql'), label: 'SQL', dateField: BFSI_STAGE_FILTER.sql.dateField, dateFieldLabel: 'SQL Change Date' };
            const stageResult = buildStage(filteredRows, startTS, endTS, cfg);
            result[region][stageKey] = { label: 'SQL', ...stageResult };
          } else {
            const cfg = getStageConfig(region, stageKey);
            if (stageKey === 'lead') {
              const stageResult = buildStage(allRows, startTS, endTS, cfg);

              const iqlRows = filterBfsiRows(allRows, 'iql');
              const iqlByRow = computeStageCountByRow(iqlRows, 'Meeting_Booked_Date__c', startTS, endTS);
              const mqlRows = filterBfsiRows(allRows, 'mql');
              const mqlByRow = computeStageCountByRow(mqlRows, 'Meeting_Executed_Date__c', startTS, endTS);
              const sqlRows = filterBfsiRows(allRows, 'sql');
              const sqlByRow = computeStageCountByRow(sqlRows, BFSI_STAGE_FILTER.sql.dateField, startTS, endTS);

              const iqlByRowScoped = filterMapToQuarterRange(iqlByRow, startTS, endTS);
              const mqlByRowScoped = filterMapToQuarterRange(mqlByRow, startTS, endTS);
              const sqlByRowScoped = filterMapToQuarterRange(sqlByRow, startTS, endTS);

              mergeExtraBuckets(stageResult, [iqlByRowScoped, mqlByRowScoped, sqlByRowScoped], startTS, endTS);
              injectStageCountColumn(stageResult.pivot, 'Meeting booked (IQL)', iqlByRowScoped);
              injectStageCountColumn(stageResult.pivot, 'Meeting Executed (MQL)', mqlByRowScoped);
              injectStageCountColumn(stageResult.pivot, 'Converted (SQL)', sqlByRowScoped);

              const mrrByRow = computeBfsiMrrByRow(sqlRows, BFSI_STAGE_FILTER.sql.dateField, startTS, endTS);
              injectMrrColumn(stageResult.pivot, mrrByRow);

              result[region][stageKey] = { label: cfg.label, ...stageResult };
            } else {
              const filteredRows = filterBfsiRows(allRows, stageKey);
              const dateCfg = BFSI_STAGE_FILTER[stageKey];
              const overrideCfg = { ...cfg, dateField: dateCfg.dateField };
              const stageResult = buildStage(filteredRows, startTS, endTS, overrideCfg);
              const subChart = computeSubSourceTrendChart(filteredRows, dateCfg.dateField, startTS, endTS);
              stageResult.chart = subChart.chart;
              stageResult.subSourceOrder = subChart.subSourceOrder;
              stageResult.chartMode = 'breakdown';
              stageResult.chartInnerLabel = 'Sub Lead Source';
              result[region][stageKey] = { label: cfg.label, ...stageResult };
            }
          }
        }
      }

      return res.status(200).json({ startDate, endDate, pod, regions: result, sfRecordBaseUrl: SF_RECORD_BASE_URL, lastUpdated: new Date().toISOString() });
    }

    if (pod === 'dimi') {
      const dimiLeadTabs = Object.values(DIMI_LEAD_REGION_SHEETS);
      const dimiSqlTabs = Object.values(DIMI_SQL_REGION_SHEETS);
      const rangesToFetch = [...dimiLeadTabs, ...dimiSqlTabs].filter(name => existingTabs.has(name));

      const batch = rangesToFetch.length
        ? await sheets.spreadsheets.values.batchGet({
          spreadsheetId: sheetId,
          ranges: rangesToFetch,
          valueRenderOption: 'UNFORMATTED_VALUE',
        })
        : { data: { valueRanges: [] } };
      const rowsByRange = new Map(rangesToFetch.map((name, i) => [name, batch.data.valueRanges[i].values || []]));
      const getTabRows = (name) => rowsByRange.get(name) || [];

      const result = {};
      for (const region of Object.keys(DIMI_LEAD_REGION_SHEETS)) {
        const leadRows = getTabRows(DIMI_LEAD_REGION_SHEETS[region]);
        const sqlRows = getTabRows(DIMI_SQL_REGION_SHEETS[region]);
        result[region] = {};

        const leadStageResult = buildStage(leadRows, startTS, endTS, DIMI_STAGE_CONFIG);
        result[region].lead = { label: 'Leads', ...leadStageResult };

        for (const [stageKey, statusValue, label] of [['iql', 'IQL', 'IQL'], ['mql', 'MQL', 'MQL']]) {
          const filtered = filterDimiRowsByStatus(leadRows, statusValue);
          // IQL/MQL feed only the Trends charts -- no pivot table is rendered for
          // them, so drop the synthetic "Total Leads" column and the per-record
          // detail payload the Leads tab needs (both would be dead weight here).
          const stageResult = buildStage(filtered, startTS, endTS, { ...DIMI_STAGE_CONFIG, label, extraTotalColumn: null, includeRecordDetail: false });
          result[region][stageKey] = { label, ...stageResult };
        }

        const sqlRegionCfg = DIMI_SQL_REGION_CONFIG[region] || DIMI_SQL_REGION_CONFIG.India;
        const sqlStage = buildDimiSqlStage(sqlRows, startTS, endTS, sqlRegionCfg);
        result[region].sql = { label: 'SQL', ...sqlStage };
      }

      return res.status(200).json({ startDate, endDate, pod, regions: result, sfRecordBaseUrl: SF_RECORD_BASE_URL, lastUpdated: new Date().toISOString() });
    }

    // --- Ecomm (default) path ---
    const jobs = [];
    for (const [region, stageSheets] of Object.entries(REGION_SHEETS)) {
      for (const stageKey of STAGE_KEYS) {
        jobs.push({ region, stageKey, sheetName: stageSheets[stageKey] });
      }
    }

    const allTabNames = [ACCOUNTS_TAB_NAME, ...jobs.map(j => j.sheetName)];
    const rangesToFetch = allTabNames.filter(name => existingTabs.has(name));

    const batch = rangesToFetch.length
      ? await sheets.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges: rangesToFetch,
        valueRenderOption: 'UNFORMATTED_VALUE',
      })
      : { data: { valueRanges: [] } };
    const rowsByRange = new Map(rangesToFetch.map((name, i) => [name, batch.data.valueRanges[i].values || []]));
    const getTabRows = (name) => rowsByRange.get(name) || [];

    const accountsRows = getTabRows(ACCOUNTS_TAB_NAME);
    const tabData = jobs.map(j => getTabRows(j.sheetName));

    const leadRowsByRegion = Object.keys(REGION_SHEETS).map(region => {
      const idx = jobs.findIndex(j => j.region === region && j.stageKey === 'lead');
      return tabData[idx];
    });
    const talVerdictMap = buildTalVerdictMap(buildFirstTouchMap(leadRowsByRegion), buildAccountCreatedMap(accountsRows));

    const result = {};
    jobs.forEach((job, i) => {
      if (!result[job.region]) result[job.region] = {};
      result[job.region][job.stageKey] = job.stageKey === 'sql'
        ? (() => {
          const regionCfg = SQL_REGION_CONFIG[job.region] || SQL_REGION_CONFIG.India;
          const [sqlStartTS, sqlEndTS] = regionCfg.fixedDateRange
            ? [dayTS(regionCfg.fixedDateRange[0]), dayTS(regionCfg.fixedDateRange[1])]
            : [startTS, endTS];
          const sqlStage = buildSqlStage(tabData[i], sqlStartTS, sqlEndTS, regionCfg);
          sqlStage.tal = computeSqlTalBreakdown(tabData[i], sqlStartTS, sqlEndTS, talVerdictMap);
          return { label: 'SQL', ...sqlStage };
        })()
        : (() => {
          const cfg = getStageConfig(job.region, job.stageKey);
          const stageResult = buildStage(tabData[i], startTS, endTS, cfg);
          if (job.stageKey === 'lead') {
            const iqlIdx = jobs.findIndex(j => j.region === job.region && j.stageKey === 'iql');
            const iqlByRow = computeStageCountByRow(tabData[iqlIdx], 'Meeting_Booked_Date__c', startTS, endTS);

            const mqlIdx = jobs.findIndex(j => j.region === job.region && j.stageKey === 'mql');
            const mqlByRow = computeStageCountByRow(tabData[mqlIdx], 'Meeting_Executed_Date__c', startTS, endTS);

            const sqlIdx = jobs.findIndex(j => j.region === job.region && j.stageKey === 'sql');
            const sqlRegionCfg = SQL_REGION_CONFIG[job.region] || SQL_REGION_CONFIG.India;
            const [sqlStartTS, sqlEndTS] = sqlRegionCfg.fixedDateRange
              ? [dayTS(sqlRegionCfg.fixedDateRange[0]), dayTS(sqlRegionCfg.fixedDateRange[1])]
              : [startTS, endTS];
            const sqlByRowRaw = computeSqlByRow(tabData[sqlIdx], sqlStartTS, sqlEndTS);

            const iqlByRowScoped = filterMapToQuarterRange(iqlByRow, startTS, endTS);
            const mqlByRowScoped = filterMapToQuarterRange(mqlByRow, startTS, endTS);
            const sqlByRow = filterMapToQuarterRange(sqlByRowRaw, startTS, endTS);
            const sqlCountByRow = new Map([...sqlByRow].map(([key, entry]) => [key, entry.cell]));

            mergeExtraBuckets(stageResult, [iqlByRowScoped, mqlByRowScoped, sqlCountByRow], startTS, endTS);

            injectStageCountColumn(stageResult.pivot, 'Meeting booked (IQL)', iqlByRowScoped);
            injectStageCountColumn(stageResult.pivot, 'Meeting Executed (MQL)', mqlByRowScoped);
            injectStageCountColumn(stageResult.pivot, 'Converted (SQL)', sqlCountByRow);
            injectMrrColumn(stageResult.pivot, sqlByRow);

            stageResult.tal = computeTalBreakdown(tabData[i], startTS, endTS, talVerdictMap);
          } else if (job.stageKey === 'iql' || job.stageKey === 'mql') {
            const dateField = job.stageKey === 'iql' ? 'Meeting_Booked_Date__c' : 'Meeting_Executed_Date__c';
            stageResult.tal = computeTalBreakdown(tabData[i], startTS, endTS, talVerdictMap, dateField);
            const subChart = computeSubSourceTrendChart(tabData[i], dateField, startTS, endTS);
            stageResult.chart = subChart.chart;
            stageResult.subSourceOrder = subChart.subSourceOrder;
            stageResult.chartMode = 'breakdown';
            stageResult.chartInnerLabel = 'Sub Lead Source';
          }
          return { label: cfg.label, ...stageResult };
        })();
    });

    for (const region of Object.keys(REGION_SHEETS)) {
      if (!result[region]) result[region] = {};
      const talAccounts = getTalAccountsByRegion(accountsRows, region);
      result[region].talAccountCount = talAccounts.count;
      result[region].talAccountRecords = talAccounts.records;
    }

    res.status(200).json({ startDate, endDate, pod, regions: result, sfRecordBaseUrl: SF_RECORD_BASE_URL, lastUpdated: new Date().toISOString() });
  } catch (err) {
    console.error('[clg-regions]', err);
    res.status(500).json({ error: err.message });
  }
}
