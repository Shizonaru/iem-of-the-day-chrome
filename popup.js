const VAULT_DAYS = 14; // 2 weeks before an IEM unlocks again

let collectionData = { collection: {} };
let rotationData = {}; // { "Brand::Name": { lastUsed: "YYYY-MM-DD", vaultedAt: "YYYY-MM-DD" } }
let pool = [];
let activeDailyId = null;
let isDailyRerolled = false;
let previousView = 'view-today';
let editingTarget = null; // null = Add mode, { brand, name } = Edit mode
let pendingImport = null; // { fileName, data, count }

const urlParams = new URLSearchParams(window.location.search);
const isTabMode = urlParams.get('mode') === 'tab';
const initialView = urlParams.get('view');
const shouldShowImport = urlParams.get('import') === '1';

// --- Date Helpers ---

function getTodayKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getTimestampKey() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${getTodayKey()}_${hh}-${mm}-${ss}`;
}

function parseDateDays(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000);
}

function formatDisplayDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  if (!m) return '—';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const year = Number(m[1]);
  const monthName = months[Number(m[2]) - 1];
  const day = Number(m[3]);
  const currentYear = new Date().getFullYear();
  return year === currentYear ? `${monthName} ${day}` : `${monthName} ${day}, ${year}`;
}

function getVaultDaysRemaining(id, todayStr) {
  const entry = rotationData[id];
  if (!entry || !entry.vaultedAt) return 0;
  const vDay = parseDateDays(entry.vaultedAt);
  const tDay = parseDateDays(todayStr);
  if (vDay === null || tDay === null) return 0;
  const diff = tDay - vDay;
  if (diff < 0 || diff >= VAULT_DAYS) return 0;
  return VAULT_DAYS - diff;
}

function isItemVaulted(id, todayStr) {
  return getVaultDaysRemaining(id, todayStr) > 0;
}

function seededRandomIndex(seedStr, max) {
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h = (h >>> 0) + 0x6D2B79F5;
  let t = Math.imul(h ^ (h >>> 15), 1 | h);
  t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
  const rand = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return Math.floor(rand * max);
}

// --- Collection Sorting & Storage ---

function sortCollectionData() {
  const raw = collectionData.collection || {};
  const sortedCollection = {};

  const sortedBrands = Object.keys(raw).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' })
  );

  for (const brand of sortedBrands) {
    const models = raw[brand];
    if (!models || typeof models !== 'object') continue;

    const sortedModels = {};
    const sortedNames = Object.keys(models).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );

    for (const name of sortedNames) {
      const meta = models[name];
      sortedModels[name] = meta && typeof meta === 'object' ? meta : {};
    }

    if (Object.keys(sortedModels).length > 0) {
      sortedCollection[brand] = sortedModels;
    }
  }

  collectionData = { collection: sortedCollection };
}

function rebuildPool() {
  pool = [];
  const root = collectionData.collection || {};
  for (const [brand, models] of Object.entries(root)) {
    for (const [name, meta] of Object.entries(models)) {
      pool.push({
        id: `${brand}::${name}`,
        brand,
        name,
        meta: meta && typeof meta === 'object' ? meta : {}
      });
    }
  }
}

async function saveCollection() {
  sortCollectionData();
  await chrome.storage.local.set({ collectionData });
  rebuildPool();
}

function showView(viewId) {
  document.querySelectorAll('.view').forEach(el => el.classList.remove('active'));
  document.getElementById(viewId).classList.add('active');
  document.body.classList.toggle('wide', viewId === 'view-collection');
}

// --- Daily Pick & Vault Logic ---

async function ensureDailyPick() {
  const today = getTodayKey();

  if (pool.length === 0) {
    activeDailyId = null;
    isDailyRerolled = false;
    return;
  }

  const saved = await chrome.storage.local.get([
    'dailyDate',
    'dailyId',
    'dailyRerolled'
  ]);

  if (saved.dailyDate === today && saved.dailyId && pool.some(item => item.id === saved.dailyId)) {
    activeDailyId = saved.dailyId;
    isDailyRerolled = Boolean(saved.dailyRerolled);
    return;
  }

  // New day (or previous daily pick was deleted): pick from unvaulted IEMs
  let eligible = pool.filter(item => !isItemVaulted(item.id, today));
  if (eligible.length === 0) {
    // Fallback if all IEMs are vaulted (e.g., collection smaller than 14 items)
    eligible = pool.length > 1 && saved.dailyId
      ? pool.filter(item => item.id !== saved.dailyId)
      : pool;
  }

  const picked = eligible[seededRandomIndex(today, eligible.length)];
  const prevMeta = rotationData[picked.id] ? { ...rotationData[picked.id] } : null;

  rotationData[picked.id] = {
    lastUsed: today,
    vaultedAt: today
  };

  activeDailyId = picked.id;
  isDailyRerolled = false;

  await chrome.storage.local.set({
    dailyDate: today,
    dailyId: picked.id,
    dailyRerolled: false,
    dailyPrevMeta: prevMeta,
    rotationData
  });
}

function renderTodayCard() {
  const today = getTodayKey();
  const vaultedCount = pool.filter(item => item.id !== activeDailyId && isItemVaulted(item.id, today)).length;

  document.getElementById('open-collection-btn').textContent = `View Collection (${pool.length})`;
  document.getElementById('reroll-btn').disabled = pool.length <= 1;
  document.getElementById('empty-import-btn').style.display = pool.length === 0 ? 'block' : 'none';

  if (pool.length === 0 || !activeDailyId) {
    document.getElementById('date-label').textContent = `IEM of the Day • ${today}`;
    document.getElementById('brand-name').textContent = 'Empty Collection';
    document.getElementById('iem-name').textContent = 'Add or import IEMs';
    document.getElementById('iem-tags').innerHTML = '';
    document.getElementById('pool-count').textContent = '0 IEMs in rotation';
    return;
  }

  const item = pool.find(i => i.id === activeDailyId);
  if (!item) return;

  document.getElementById('date-label').textContent =
    isDailyRerolled ? `IEM of the Day • ${today} (Re-rolled)` : `IEM of the Day • ${today}`;
  document.getElementById('brand-name').textContent = item.brand;
  document.getElementById('iem-name').textContent = item.name;

  const tagsEl = document.getElementById('iem-tags');
  tagsEl.innerHTML = '';
  for (const [key, val] of Object.entries(item.meta)) {
    if (!val) continue;
    const span = document.createElement('span');
    span.className = 'tag';
    span.textContent = `${key}: ${val}`;
    tagsEl.appendChild(span);
  }

  document.getElementById('pool-count').textContent =
    vaultedCount > 0
      ? `${pool.length} IEM${pool.length === 1 ? '' : 's'} • ${vaultedCount} vaulted`
      : `${pool.length} IEM${pool.length === 1 ? '' : 's'} in rotation`;
}

function renderBrandSuggestions() {
  const datalist = document.getElementById('brand-suggestions');
  datalist.innerHTML = '';
  for (const brand of Object.keys(collectionData.collection || {})) {
    const opt = document.createElement('option');
    opt.value = brand;
    datalist.appendChild(opt);
  }
}

function renderTable() {
  const today = getTodayKey();
  document.getElementById('collection-title').textContent = `My Collection (${pool.length})`;

  const query = document.getElementById('search-input').value.trim().toLowerCase();
  const tbody = document.getElementById('collection-tbody');
  const emptyMsg = document.getElementById('empty-table-msg');
  const emptyText = document.getElementById('empty-table-text');
  const emptyActions = document.getElementById('empty-table-actions');
  tbody.innerHTML = '';

  const filtered = pool.filter(item => {
    if (!query) return true;
    const metaText = Object.entries(item.meta).map(([k, v]) => `${k} ${v}`).join(' ').toLowerCase();
    const rot = rotationData[item.id] || {};
    const isToday = item.id === activeDailyId;
    const daysLeft = getVaultDaysRemaining(item.id, today);
    const statusText = isToday ? 'iem of the day' : (daysLeft > 0 ? 'vaulted' : '');
    const dateText = rot.lastUsed ? `${rot.lastUsed} ${formatDisplayDate(rot.lastUsed)}`.toLowerCase() : '';

    return (
      item.brand.toLowerCase().includes(query) ||
      item.name.toLowerCase().includes(query) ||
      metaText.includes(query) ||
      statusText.includes(query) ||
      dateText.includes(query)
    );
  });

  if (pool.length === 0) {
    emptyMsg.style.display = 'block';
    emptyText.textContent = 'Your collection is empty. Add an IEM or import an existing collection.json.';
    emptyActions.style.display = 'flex';
  } else if (filtered.length === 0) {
    emptyMsg.style.display = 'block';
    emptyText.textContent = 'No IEMs match your filter.';
    emptyActions.style.display = 'none';
  } else {
    emptyMsg.style.display = 'none';
  }

  for (const item of filtered) {
    const tr = document.createElement('tr');
    const isToday = item.id === activeDailyId;
    if (isToday) {
      tr.classList.add('is-today');
    }

    const tdBrand = document.createElement('td');
    tdBrand.className = 'td-brand';
    tdBrand.textContent = item.brand;

    const tdModel = document.createElement('td');
    tdModel.className = 'td-model';
    tdModel.textContent = item.name;

    const tdMeta = document.createElement('td');
    tdMeta.className = 'td-meta';
    const metaEntries = Object.entries(item.meta).filter(([, v]) => v);
    if (metaEntries.length === 0) {
      tdMeta.textContent = '—';
    } else {
      for (const [k, v] of metaEntries) {
        const pill = document.createElement('span');
        pill.className = 'meta-pill';
        pill.textContent = `${k}: ${v}`;
        tdMeta.appendChild(pill);
      }
    }

    // Last Used + Status Column
    const tdLastUsed = document.createElement('td');
    tdLastUsed.className = 'td-last-used';
    const rot = rotationData[item.id] || {};
    const wrap = document.createElement('div');
    wrap.className = 'last-used-wrap';

    const dateSpan = document.createElement('span');
    dateSpan.textContent = rot.lastUsed ? formatDisplayDate(rot.lastUsed) : '—';
    if (rot.lastUsed) dateSpan.title = rot.lastUsed;
    wrap.appendChild(dateSpan);

    if (isToday) {
      const badge = document.createElement('span');
      badge.className = 'status-badge badge-today';
      badge.textContent = 'IEM of the Day';
      wrap.appendChild(badge);
    } else {
      const daysLeft = getVaultDaysRemaining(item.id, today);
      if (daysLeft > 0) {
        const badge = document.createElement('span');
        badge.className = 'status-badge badge-vaulted';
        badge.textContent = 'Vaulted';
        badge.title = `Unlocks in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;
        wrap.appendChild(badge);
      }
    }

    tdLastUsed.appendChild(wrap);

    // Actions Column
    const tdActions = document.createElement('td');
    const actionWrap = document.createElement('div');
    actionWrap.className = 'td-actions';

    const editBtn = document.createElement('button');
    editBtn.className = 'btn-edit';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('click', () => openEditForm(item));

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'btn-danger';
    deleteBtn.textContent = 'Delete';
    deleteBtn.dataset.confirm = 'false';

    let resetTimer;
    deleteBtn.addEventListener('click', async () => {
      if (deleteBtn.dataset.confirm === 'false') {
        deleteBtn.dataset.confirm = 'true';
        deleteBtn.textContent = 'Confirm?';
        deleteBtn.classList.add('confirming');
        resetTimer = setTimeout(() => {
          deleteBtn.dataset.confirm = 'false';
          deleteBtn.textContent = 'Delete';
          deleteBtn.classList.remove('confirming');
        }, 3000);
        return;
      }
      clearTimeout(resetTimer);
      await deleteIEM(item.brand, item.name);
    });

    actionWrap.append(editBtn, deleteBtn);
    tdActions.appendChild(actionWrap);
    tr.append(tdBrand, tdModel, tdMeta, tdLastUsed, tdActions);
    tbody.appendChild(tr);
  }
}

async function deleteIEM(brand, name) {
  const id = `${brand}::${name}`;
  const brandGroup = collectionData.collection[brand];
  if (brandGroup && name in brandGroup) {
    delete brandGroup[name];
    if (Object.keys(brandGroup).length === 0) {
      delete collectionData.collection[brand];
    }
  }

  delete rotationData[id];
  await chrome.storage.local.set({ rotationData });

  if (activeDailyId === id) {
    await chrome.storage.local.remove(['dailyDate', 'dailyId', 'dailyRerolled', 'dailyPrevMeta']);
    activeDailyId = null;
  }

  await saveCollection();
  await ensureDailyPick();
  renderTable();
  renderTodayCard();
  showTableStatus(`Deleted ${brand} ${name}`);
}

function showTableStatus(msg, isError = false) {
  const el = document.getElementById('table-status');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  setTimeout(() => {
    if (el.textContent === msg) {
      el.textContent = '';
      el.classList.remove('error');
    }
  }, 3500);
}

// --- Import Helpers ---

function normalizeImportedJson(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('JSON must be an object.');
  }

  let source = raw.collection;
  if (source === undefined) {
    source = raw;
  }

  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('Expected a "collection" object with brands and IEMs.');
  }

  const normalized = {};
  let count = 0;

  for (const [rawBrand, models] of Object.entries(source)) {
    const brand = String(rawBrand).trim();
    if (!brand || !models || typeof models !== 'object') continue;

    if (Array.isArray(models)) {
      for (const entry of models) {
        const name = String(entry).trim();
        if (!name) continue;
        if (!normalized[brand]) normalized[brand] = {};
        normalized[brand][name] = {};
        count++;
      }
    } else {
      for (const [rawName, meta] of Object.entries(models)) {
        const name = String(rawName).trim();
        if (!name) continue;
        if (!normalized[brand]) normalized[brand] = {};
        normalized[brand][name] =
          meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...meta } : {};
        count++;
      }
    }
  }

  if (count === 0) {
    throw new Error('No valid IEMs found in that JSON file.');
  }

  return { data: { collection: normalized }, count };
}

async function applyImportReplace(importedData, count) {
  collectionData = importedData;
  rotationData = {};
  activeDailyId = null;

  await chrome.storage.local.remove(['dailyDate', 'dailyId', 'dailyRerolled', 'dailyPrevMeta']);
  await chrome.storage.local.set({ rotationData });
  await saveCollection();
  await ensureDailyPick();

  renderTable();
  renderTodayCard();
  showTableStatus(`Imported ${count} IEM${count === 1 ? '' : 's'}`);
}

async function applyImportMerge(importedData) {
  if (!collectionData.collection) collectionData.collection = {};
  let addedCount = 0;

  for (const [inBrand, models] of Object.entries(importedData.collection)) {
    const existingBrand = Object.keys(collectionData.collection).find(
      b => b.toLowerCase() === inBrand.toLowerCase()
    );
    const targetBrand = existingBrand || inBrand;
    if (!collectionData.collection[targetBrand]) {
      collectionData.collection[targetBrand] = {};
    }

    for (const [inName, inMeta] of Object.entries(models)) {
      const existingName = Object.keys(collectionData.collection[targetBrand]).find(
        n => n.toLowerCase() === inName.toLowerCase()
      );
      if (!existingName) {
        collectionData.collection[targetBrand][inName] = { ...inMeta };
        addedCount++;
      } else {
        const currMeta = collectionData.collection[targetBrand][existingName];
        for (const [k, v] of Object.entries(inMeta)) {
          if (v && !currMeta[k]) currMeta[k] = v;
        }
      }
    }
  }

  await saveCollection();
  await ensureDailyPick();
  renderTable();
  renderTodayCard();
  showTableStatus(
    addedCount > 0 ? `Merged ${addedCount} new IEM${addedCount === 1 ? '' : 's'}` : 'Merged (no new IEMs found)'
  );
}

async function handleImportedFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const { data, count } = normalizeImportedJson(parsed);

    document.getElementById('import-banner').classList.remove('active');

    if (pool.length === 0) {
      await applyImportReplace(data, count);
    } else {
      pendingImport = { fileName: file.name, data, count };
      document.getElementById('import-confirm-text').textContent =
        `Import "${file.name}" (${count} IEM${count === 1 ? '' : 's'}) into existing collection?`;
      document.getElementById('import-confirm-bar').classList.add('active');
    }
  } catch (err) {
    showTableStatus(`Import failed: ${err.message}`, true);
  }
}

function triggerImportFlow() {
  if (isTabMode) {
    document.getElementById('import-banner').classList.add('active');
    document.getElementById('import-file-input').click();
  } else {
    chrome.tabs.create({
      url: chrome.runtime.getURL('popup.html?mode=tab&view=collection&import=1')
    });
  }
}

async function loadFromBundledJson() {
  const res = await fetch(chrome.runtime.getURL('collection.json'), { cache: 'no-store' });
  const data = await res.json();
  return data && data.collection ? data : { collection: {} };
}

async function init() {
  if (isTabMode) {
    document.body.classList.add('tab-mode');
    document.title = 'IEM Collection';
  }

  try {
    const saved = await chrome.storage.local.get(['collectionData', 'rotationData']);
    if (saved.collectionData && typeof saved.collectionData === 'object') {
      collectionData = saved.collectionData;
    } else {
      collectionData = await loadFromBundledJson();
    }

    rotationData = saved.rotationData && typeof saved.rotationData === 'object'
      ? saved.rotationData
      : {};

    await saveCollection();
    await ensureDailyPick();
    renderTodayCard();

    if (initialView === 'collection') {
      renderTable();
      showView('view-collection');
      if (isTabMode && shouldShowImport) {
        document.getElementById('import-banner').classList.add('active');
      }
    }
  } catch (err) {
    document.getElementById('iem-name').textContent = 'Error loading JSON';
    document.getElementById('pool-count').textContent = err.message;
  }
}

// Keep popup and open collection tabs synced automatically
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  let shouldRefresh = false;

  if (changes.collectionData?.newValue) {
    collectionData = changes.collectionData.newValue;
    rebuildPool();
    shouldRefresh = true;
  }
  if (changes.rotationData?.newValue) {
    rotationData = changes.rotationData.newValue;
    shouldRefresh = true;
  }
  if (changes.dailyId) {
    activeDailyId = changes.dailyId.newValue || null;
    shouldRefresh = true;
  }
  if (changes.dailyRerolled) {
    isDailyRerolled = Boolean(changes.dailyRerolled.newValue);
    shouldRefresh = true;
  }

  if (shouldRefresh) {
    renderTodayCard();
    renderTable();
  }
});

// --- View & Form Helpers ---

function openAddForm(fromView) {
  editingTarget = null;
  previousView = fromView;

  document.getElementById('form-title').textContent = 'Add IEM';
  document.getElementById('form-submit-btn').textContent = 'Save to Collection';
  document.getElementById('add-form').reset();
  document.getElementById('form-error').textContent = '';

  renderBrandSuggestions();
  showView('view-add');
  document.getElementById('input-brand').focus();
}

function openEditForm(item) {
  editingTarget = { brand: item.brand, name: item.name };
  previousView = 'view-collection';

  document.getElementById('form-title').textContent = 'Edit IEM';
  document.getElementById('form-submit-btn').textContent = 'Save Changes';
  document.getElementById('form-error').textContent = '';

  document.getElementById('input-brand').value = item.brand;
  document.getElementById('input-name').value = item.name;
  document.getElementById('input-driver').value = item.meta.driver || '';
  document.getElementById('input-tips').value = item.meta.tips || '';
  document.getElementById('input-cable').value = item.meta.cable || '';

  renderBrandSuggestions();
  showView('view-add');
  document.getElementById('input-name').focus();
}

// --- Event Listeners ---

document.getElementById('reroll-btn').addEventListener('click', async () => {
  if (pool.length <= 1) return;
  const today = getTodayKey();
  const saved = await chrome.storage.local.get(['dailyPrevMeta']);

  // Restore the skipped IEM's previous state so skipping it doesn't falsely vault it
  if (activeDailyId) {
    if (saved.dailyPrevMeta) {
      rotationData[activeDailyId] = saved.dailyPrevMeta;
    } else {
      delete rotationData[activeDailyId];
    }
  }

  let eligible = pool.filter(item => item.id !== activeDailyId && !isItemVaulted(item.id, today));
  if (eligible.length === 0) {
    eligible = pool.filter(item => item.id !== activeDailyId);
  }

  const nextItem = eligible[Math.floor(Math.random() * eligible.length)];
  const nextPrevMeta = rotationData[nextItem.id] ? { ...rotationData[nextItem.id] } : null;

  rotationData[nextItem.id] = {
    lastUsed: today,
    vaultedAt: today
  };

  activeDailyId = nextItem.id;
  isDailyRerolled = true;

  await chrome.storage.local.set({
    dailyDate: today,
    dailyId: nextItem.id,
    dailyRerolled: true,
    dailyPrevMeta: nextPrevMeta,
    rotationData
  });

  renderTodayCard();
  renderTable();
});

document.getElementById('open-collection-btn').addEventListener('click', () => {
  renderTable();
  showView('view-collection');
});

document.getElementById('open-tab-btn').addEventListener('click', () => {
  chrome.tabs.create({
    url: chrome.runtime.getURL('popup.html?mode=tab&view=collection')
  });
});

document.getElementById('back-from-collection').addEventListener('click', () => {
  renderTodayCard();
  showView('view-today');
});

document.getElementById('open-add-btn').addEventListener('click', () => openAddForm('view-today'));
document.getElementById('open-add-from-table').addEventListener('click', () => openAddForm('view-collection'));
document.getElementById('empty-table-add-btn').addEventListener('click', () => openAddForm('view-collection'));

document.getElementById('empty-import-btn').addEventListener('click', triggerImportFlow);
document.getElementById('empty-table-import-btn').addEventListener('click', triggerImportFlow);
document.getElementById('import-btn').addEventListener('click', triggerImportFlow);

document.getElementById('import-browse-btn').addEventListener('click', () => {
  document.getElementById('import-file-input').click();
});
document.getElementById('import-dismiss-btn').addEventListener('click', () => {
  document.getElementById('import-banner').classList.remove('active');
});

const fileInput = document.getElementById('import-file-input');
fileInput.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  fileInput.value = '';
  await handleImportedFile(file);
});

const importBanner = document.getElementById('import-banner');
importBanner.addEventListener('dragover', (e) => {
  e.preventDefault();
  importBanner.classList.add('dragover');
});
importBanner.addEventListener('dragleave', () => {
  importBanner.classList.remove('dragover');
});
importBanner.addEventListener('drop', async (e) => {
  e.preventDefault();
  importBanner.classList.remove('dragover');
  const file = e.dataTransfer?.files?.[0];
  await handleImportedFile(file);
});

document.getElementById('import-replace-btn').addEventListener('click', async () => {
  if (!pendingImport) return;
  const { data, count } = pendingImport;
  pendingImport = null;
  document.getElementById('import-confirm-bar').classList.remove('active');
  await applyImportReplace(data, count);
});

document.getElementById('import-merge-btn').addEventListener('click', async () => {
  if (!pendingImport) return;
  const { data } = pendingImport;
  pendingImport = null;
  document.getElementById('import-confirm-bar').classList.remove('active');
  await applyImportMerge(data);
});

document.getElementById('import-cancel-btn').addEventListener('click', () => {
  pendingImport = null;
  document.getElementById('import-confirm-bar').classList.remove('active');
});

document.getElementById('back-from-add').addEventListener('click', () => {
  editingTarget = null;
  if (previousView === 'view-collection') renderTable();
  else renderTodayCard();
  showView(previousView);
});

document.getElementById('search-input').addEventListener('input', renderTable);

document.getElementById('add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = document.getElementById('form-error');
  errorEl.textContent = '';

  const rawBrand = document.getElementById('input-brand').value.trim();
  const name = document.getElementById('input-name').value.trim();
  const driver = document.getElementById('input-driver').value.trim();
  const tips = document.getElementById('input-tips').value.trim();
  const cable = document.getElementById('input-cable').value.trim();

  if (!rawBrand || !name) {
    errorEl.textContent = 'Brand and IEM Name are required.';
    return;
  }

  if (!collectionData.collection) collectionData.collection = {};

  const isEditingSameBrandCase =
    editingTarget && rawBrand.toLowerCase() === editingTarget.brand.toLowerCase();
  const existingBrandKey = Object.keys(collectionData.collection).find(
    b => b.toLowerCase() === rawBrand.toLowerCase()
  );
  const brand = isEditingSameBrandCase ? rawBrand : (existingBrandKey || rawBrand);

  const targetModels = collectionData.collection[existingBrandKey || brand] || {};
  const duplicate = Object.keys(targetModels).some(existingName => {
    const isSelf =
      editingTarget &&
      (existingBrandKey || brand).toLowerCase() === editingTarget.brand.toLowerCase() &&
      existingName.toLowerCase() === editingTarget.name.toLowerCase();
    return !isSelf && existingName.toLowerCase() === name.toLowerCase();
  });

  if (duplicate) {
    errorEl.textContent = `${brand} ${name} is already in your collection.`;
    return;
  }

  let meta = {};
  if (editingTarget) {
    const oldMeta = collectionData.collection[editingTarget.brand]?.[editingTarget.name];
    if (oldMeta && typeof oldMeta === 'object') {
      meta = { ...oldMeta };
    }
  }

  if (driver) meta.driver = driver; else delete meta.driver;
  if (tips) meta.tips = tips; else delete meta.tips;
  if (cable) meta.cable = cable; else delete meta.cable;

  let statusMsg = `Added ${brand} ${name}`;

  if (editingTarget) {
    const oldId = `${editingTarget.brand}::${editingTarget.name}`;
    const newId = `${brand}::${name}`;

    if (collectionData.collection[editingTarget.brand]) {
      delete collectionData.collection[editingTarget.brand][editingTarget.name];
      if (Object.keys(collectionData.collection[editingTarget.brand]).length === 0) {
        delete collectionData.collection[editingTarget.brand];
      }
    }

    if (oldId !== newId) {
      if (rotationData[oldId]) {
        rotationData[newId] = rotationData[oldId];
        delete rotationData[oldId];
        await chrome.storage.local.set({ rotationData });
      }
      if (activeDailyId === oldId) {
        activeDailyId = newId;
        await chrome.storage.local.set({ dailyId: newId });
      }
    }

    statusMsg = `Updated ${brand} ${name}`;
    editingTarget = null;
  }

  if (!collectionData.collection[brand]) {
    collectionData.collection[brand] = {};
  }
  collectionData.collection[brand][name] = meta;

  await saveCollection();
  await ensureDailyPick();
  renderTable();
  renderTodayCard();
  showView('view-collection');
  showTableStatus(statusMsg);
});

document.getElementById('export-btn').addEventListener('click', () => {
  const fileName = `collection-${getTimestampKey()}.json`;
  const blob = new Blob([JSON.stringify(collectionData, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
  showTableStatus(`Exported ${fileName}`);
});

document.getElementById('clear-vault-btn').addEventListener('click', async () => {
  const today = getTodayKey();
  let clearedCount = 0;

  for (const [id, entry] of Object.entries(rotationData)) {
    if (entry && entry.vaultedAt) {
      if (id !== activeDailyId && isItemVaulted(id, today)) {
        clearedCount++;
      }
      delete entry.vaultedAt;
    }
  }

  await chrome.storage.local.set({ rotationData });
  renderTable();
  renderTodayCard();
  showTableStatus(
    clearedCount > 0
      ? `Cleared vault (${clearedCount} unlocked)`
      : 'Cleared all vault statuses'
  );
});

const reloadBtn = document.getElementById('reload-json-btn');
let reloadTimer;
reloadBtn.addEventListener('click', async () => {
  if (reloadBtn.dataset.confirm !== 'true') {
    reloadBtn.dataset.confirm = 'true';
    reloadBtn.textContent = 'Overwrite changes? Click again';
    reloadBtn.style.color = '#f7768e';
    reloadTimer = setTimeout(() => {
      reloadBtn.dataset.confirm = 'false';
      reloadBtn.textContent = 'Reset to Starter';
      reloadBtn.style.color = '';
    }, 3000);
    return;
  }

  clearTimeout(reloadTimer);
  reloadBtn.dataset.confirm = 'false';
  reloadBtn.textContent = 'Reset to Starter';
  reloadBtn.style.color = '';

  collectionData = await loadFromBundledJson();
  rotationData = {};
  activeDailyId = null;

  await chrome.storage.local.remove(['dailyDate', 'dailyId', 'dailyRerolled', 'dailyPrevMeta']);
  await chrome.storage.local.set({ rotationData });
  await saveCollection();
  await ensureDailyPick();
  renderTable();
  renderTodayCard();
  showTableStatus('Reset to starter collection.json');
});

init();