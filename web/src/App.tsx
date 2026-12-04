import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { ChartScatter, ChevronDown, FolderOpen, Image as ImageIcon, LayoutGrid, Moon, PanelLeft, Search, SlidersHorizontal, Sun, X } from 'lucide-react';
import Gallery from './Gallery';
import type { GalleryHandle } from './Gallery';
import Timeline from './Timeline';
import Embedding from './Embedding';
import type { MapHandle } from './Embedding';
import Viewer from './Viewer';
import Sidebar from './Sidebar';
import { Progress, useEstimate } from './Progress';
import { Activity, searchWork } from './Activity';
import { Lockup, Mark } from './Logo';
import { FilterPanel, FolderChooser, FolderPanel, SearchMenu } from './Panels';
import { APP_NAME, IMAGE_DRAG, countNoun, defaults, draggedImage, fileName, filterParams, imageUrl, isFiltered, plural, post, preparing, rangeLabel, readPreferences, request, savePreferences, searchCondition, SET_UP, slowMotion, typeLabel } from './types';
import type { Filters, Picture, Results, SearchMode, Status, Timeline as TimelineData, View } from './types';
const initial = readPreferences();
// Reloading the page, with Cmd or Ctrl and R, also rescans the folder at once, trying again what could not be read.
let reloaded = (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload';
const IMAGE_ID = /^[a-f0-9]{64}$/;
const droppable = (e: React.DragEvent) => e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes(IMAGE_DRAG);
const typing = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select'));
// An image dropped anywhere across the top of the window, down to this far below the search bar, counts as
// dropped on it.
const DROP_REACH = 96;
// A grid this short fits in a few screens and needs no timeline.
const TIMELINE_MIN = 100;
// PAGE_SIZE and MAX_PAGE on the server.
const PAGE_SIZE = 80;
const MAX_PAGE = 2500;
// UPLOAD_LIMIT on the server.
const UPLOAD_LIMIT = 20 * 1024 * 1024;
// The narrow layout in styles.css, where the sidebar opens over the grid rather than beside it.
const NARROW = matchMedia('(max-width: 720px)');
const watchNarrow = (change: () => void) => { NARROW.addEventListener('change', change); return () => NARROW.removeEventListener('change', change); };
type PanelName = 'filters' | 'folder' | 'search';
type Asked = 'nothing' | 'name' | 'words' | 'image';
// A search as it was asked: the words and the mode they were asked in, or the image to match.
interface Asking { text: string; mode: SearchMode | null; similar: string; upload: File | null }
const NO_SEARCH: Asking = { text: '', mode: null, similar: '', upload: null };
const sameSearch = (a: Asking, b: Asking) => a.text === b.text && a.mode === b.mode && a.similar === b.similar && a.upload === b.upload;
// The count under the search bar, "Showing 120 images", for the folder chosen in the sidebar. The map counts the matches
// it lights.
function countLabel(asked: Asked, mapped: boolean, total: number, lit: number, noun: string) {
  const count = asked === 'nothing' ? total : mapped ? lit : total;
  if (!count) return asked === 'nothing' ? plural(0, noun) : 'No matches';
  if (asked === 'nothing') return `Showing ${plural(count, noun)}`;
  if (asked === 'name') return `Showing ${plural(count, 'match', 'matches')}`;
  return `Showing ${plural(count, `most similar ${noun}`)}`;
}
export default function App() {
  const [filters, setFilters] = useState(initial.filters);
  const [theme, setTheme] = useState(initial.theme);
  const [view, setView] = useState<View>(initial.view);
  // The sidebar stays as it was left in a wide window. In a narrow one it opens over the grid only when asked, and closes
  // again once a folder is chosen.
  const [sidebar, setSidebar] = useState(initial.sidebar);
  const [drawer, setDrawer] = useState(false);
  const narrow = useSyncExternalStore(watchNarrow, () => NARROW.matches);
  // The folder the filters and grid belong to; a different folder resets what only made sense in the old one.
  const [root, setRoot] = useState(initial.root);
  const [picked, setPicked] = useState<Picture | null>(null);
  const [query, setQuery] = useState(new URLSearchParams(location.search).get('q') || '');
  const [submitted, setSubmitted] = useState(query);
  const [mode, setMode] = useState<SearchMode>('visual');
  const [status, setStatus] = useState<Status | null>(null);
  const search = status?.library?.search ?? null;
  const condition = status && search ? searchCondition(status.model, search) : null;
  const visualReady = condition === 'on';
  // Until visual search can answer, typed queries search file names.
  const effectiveMode: SearchMode = visualReady ? mode : 'name';
  // A query keeps the mode it was asked in, so images being prepared never change its results underneath it.
  const [askedMode, setAskedMode] = useState<SearchMode | null>(null);
  const queryMode = submitted ? askedMode ?? effectiveMode : '';
  const [similar, setSimilar] = useState('');
  const [upload, setUpload] = useState<File | null>(null);
  const [items, setItems] = useState<Picture[]>([]);
  // Whether the images listed are in date order, so the grid heads each month. It changes with the list rather than
  // with the search, since a cleared search still shows its matches, in their own order, until the dated list arrives.
  const [dated, setDated] = useState(true);
  const [total, setTotal] = useState(0);
  // How many tiles the grid shows in each folder for the search and filters, from its first page, and the folder they
  // were counted in.
  const [counts, setCounts] = useState<{ root: string; folders: Record<string, number> } | null>(null);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [panel, setPanel] = useState<PanelName | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [revision, setRevision] = useState(0);
  const [live, setLive] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [overSearch, setOverSearch] = useState(false);
  // An image lifted from the map, drawn under the pointer while it is carried.
  const [carried, setCarried] = useState<{ id: string; x: number; y: number } | null>(null);
  const mapped = view === 'map';
  const folder = status?.folder ?? null;
  const library = status?.library ?? null;
  const ready = !!folder && folder.id === root;
  const searchRef = useRef<HTMLInputElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const galleryRef = useRef<GalleryHandle>(null);
  const mapRef = useRef<MapHandle>(null);
  // Each panel opens under its own control, whatever opened it.
  const anchors = { search: useRef<HTMLFormElement>(null), filters: useRef<HTMLButtonElement>(null), folder: useRef<HTMLButtonElement>(null) };
  const anchor = (name: PanelName) => anchors[name].current;
  const nearSearch = (y: number) => {
    const bar = anchors.search.current?.getBoundingClientRect();
    return !!bar && y < bar.bottom + DROP_REACH;
  };
  const uploadRef = useRef<HTMLInputElement>(null);
  const requestId = useRef(0);
  // The request whose first page the list holds. Until the current one's arrives, the list is the last request's,
  // and a page appended to it would mix the two.
  const listed = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);
  const paging = useRef(false);
  const dragDepth = useRef(0);
  const previousRevision = useRef<string>('');
  const viewerOpen = useRef(false);
  const refreshPending = useRef(false);
  viewerOpen.current = selected !== null || picked !== null;
  useEffect(() => { if (selected === null && picked === null && refreshPending.current) { refreshPending.current = false; setLive(n => n + 1); } }, [selected, picked]);
  useEffect(() => { document.documentElement.dataset.theme = theme; savePreferences({ theme, filters, view, root, sidebar }); }, [theme, filters, view, root, sidebar]);

  // Light and dark cross-fade, where the browser can, instead of every colour changing in one frame.
  const switchTheme = () => {
    const next = theme === 'light' ? 'dark' : 'light';
    if (document.startViewTransition) document.startViewTransition(() => flushSync(() => setTheme(next))); else setTheme(next);
  };
  const clearSearch = useCallback(() => { setQuery(''); setSubmitted(''); setAskedMode(null); setSimilar(''); setUpload(null); }, []);
  useEffect(() => { history.replaceState(null, '', submitted ? `?q=${encodeURIComponent(submitted)}` : location.pathname); }, [submitted]);
  // Every change to the search, clearing it included, is a step that Cmd or Ctrl and Z undoes, and with Shift redoes.
  const asking = useMemo<Asking>(() => ({ text: submitted, mode: askedMode, similar, upload }), [submitted, askedMode, similar, upload]);
  const searches = useRef({ past: [] as Asking[], shown: asking, future: [] as Asking[] });
  useEffect(() => {
    const steps = searches.current;
    if (sameSearch(asking, steps.shown)) return;
    steps.past.push(steps.shown); steps.future = []; steps.shown = asking;
  }, [asking]);
  // Returns whether there was a search to go back or forward to. A viewer or panel closes, since it showed the old one.
  const stepSearch = useCallback((back: boolean) => {
    const steps = searches.current;
    const to = (back ? steps.past : steps.future).pop();
    if (!to) return false;
    (back ? steps.future : steps.past).push(steps.shown);
    steps.shown = to;
    setSelected(null); setPicked(null); setPanel(null);
    setQuery(to.text); setSubmitted(to.text); setAskedMode(to.mode); setSimilar(to.similar); setUpload(to.upload);
    return true;
  }, []);
  const applyStatus = useCallback((data: Status) => {
    setStatus(data); setOffline(false);
    // A scan that committed changes refreshes the grid in place, or once the viewer closes.
    const mark = data.folder && data.library ? `${data.folder.id}:${data.library.revision}` : '';
    if (previousRevision.current && mark && previousRevision.current !== mark && previousRevision.current.split(':')[0] === data.folder!.id) {
      if (viewerOpen.current) refreshPending.current = true; else setLive(n => n + 1);
    }
    previousRevision.current = mark;
  }, []);
  const refreshStatus = useCallback(async () => {
    try { applyStatus(await request<Status>('/api/status')); } catch { setOffline(true); }
  }, [applyStatus]);
  // Download the search model if needed and prepare the folder; the status line follows along.
  const setUpSearch = useCallback(async () => {
    try { await post('/api/search/index'); } catch (e) { setError((e as Error).message); }
    void refreshStatus();
  }, [refreshStatus]);
  // Poll quickly while progress is moving, gently otherwise.
  const polling = status?.library?.scan.state === 'scanning' || (!!search && preparing(search)) ? 1000 : 4000;
  useEffect(() => { void refreshStatus(); const timer = setInterval(refreshStatus, polling); return () => clearInterval(timer); }, [refreshStatus, polling]);
  useEffect(() => {
    if (!ready || !reloaded) return;
    reloaded = false;
    post('/api/scan').then(refreshStatus, () => { /* The minute's own scan follows. */ });
  }, [ready, refreshStatus]);
  // Another folder was opened, here or from the command line: its subfolders and searches start fresh.
  useEffect(() => {
    if (!status) return;
    const id = status.folder?.id ?? '';
    if (id === root) return;
    if (root) { setFilters(f => ({ ...f, folder: '' })); clearSearch(); searches.current = { past: [], shown: NO_SEARCH, future: [] }; setSelected(null); setPicked(null); window.scrollTo({ top: 0 }); }
    setRoot(id);
  }, [status, root, clearSearch]);

  const fetchResults = useCallback(async (offset: number, signal?: AbortSignal, limit = PAGE_SIZE) => {
    const params = new URLSearchParams({ ...filterParams(filters), q: submitted, mode: queryMode, similar, offset: String(offset), limit: String(limit) });
    const dated = !submitted && !similar && !upload;
    if (upload) return { ...await request<Results>(`/api/search/image?${params}`, { method: 'POST', body: upload, headers: { 'Content-Type': upload.type || 'application/octet-stream' }, signal }), dated };
    return { ...await request<Results>(`/api/images?${params}`, { signal }), dated };
  }, [filters, submitted, queryMode, similar, upload]);
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    const id = ++requestId.current;
    paging.current = false; setLoading(true); setLoadingMore(false); setError(''); setSelected(null);
    fetchResults(0, controller.signal).then(data => { if (id !== requestId.current) return; listed.current = id; setItems(data.items); setDated(data.dated); setTotal(data.total); setMore(data.hasMore); if (data.folders) setCounts({ root, folders: data.folders }); }).catch(e => { if (e.name !== 'AbortError' && id === requestId.current) { setError(e.message); setItems([]); } }).finally(() => { if (id === requestId.current) setLoading(false); });
    return () => controller.abort();
  }, [fetchResults, revision, ready, root]);
  const loadMore = async () => {
    if (paging.current || listed.current !== requestId.current) return false;
    paging.current = true; const id = requestId.current; setLoadingMore(true); setError('');
    try { const data = await fetchResults(items.length); if (id === requestId.current) { setItems(old => { const seen = new Set(old.map(item => item.id)); return [...old, ...data.items.filter(item => !seen.has(item.id))]; }); setMore(data.hasMore); return true; } } catch (e) { if (id === requestId.current) setError((e as Error).message); } finally { if (id === requestId.current) { paging.current = false; setLoadingMore(false); } }
    return false;
  };
  // Infinite scroll: the next page loads before the end of the grid comes into view.
  const loadMoreRef = useRef(loadMore);
  loadMoreRef.current = loadMore;
  useEffect(() => {
    if (!more || loading || error || mapped || !sentinel.current) return;
    const observer = new IntersectionObserver(entries => { if (entries[0].isIntersecting) void loadMoreRef.current(); }, { rootMargin: '0px 0px 1500px 0px' });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [more, loading, error, mapped, items.length]);
  // A finished scan refreshes what is loaded in place: no loading state, no jump, viewer untouched.
  const liveRef = useRef({ fetchResults, count: 0, root });
  liveRef.current = { fetchResults, count: items.length, root };
  useEffect(() => {
    if (!live) return;
    const controller = new AbortController(); const id = requestId.current; const { fetchResults: fetchFresh, count, root: counted } = liveRef.current;
    fetchFresh(0, controller.signal, Math.min(200, Math.max(PAGE_SIZE, count))).then(data => {
      if (id !== requestId.current) return;
      setItems(old => { const fresh = new Set(data.items.map(item => item.id)); const merged = [...data.items, ...old.slice(data.items.length).filter(item => !fresh.has(item.id))]; setMore(data.total > merged.length); return merged; });
      setTotal(data.total);
      if (data.folders) setCounts({ root: counted, folders: data.folders });
    }).catch(() => { /* The next scan retries; the loaded grid stays as it was. */ });
    return () => controller.abort();
  }, [live]);
  // A jump down the timeline loads every page above its target, in as few requests as the server allows.
  const loadedRef = useRef({ items, more });
  loadedRef.current = { items, more };
  const reachTarget = useRef(-1);
  const reaching = useRef<Promise<void> | null>(null);
  const loadThrough = useCallback(async () => {
    const id = requestId.current;
    // Holding the paging lock for the whole jump keeps infinite scroll from appending underneath it.
    while (paging.current) await new Promise(done => setTimeout(done, 50));
    if (listed.current !== id) return;
    paging.current = true; setLoadingMore(true); setError('');
    const start = loadedRef.current;
    let { items: list, more: hasMore } = start;
    try {
      while (list.length <= reachTarget.current && hasMore && id === requestId.current) {
        const data = await fetchResults(list.length, undefined, Math.min(MAX_PAGE, reachTarget.current + 1 - list.length + PAGE_SIZE));
        const seen = new Set(list.map(item => item.id));
        list = [...list, ...data.items.filter(item => !seen.has(item.id))];
        hasMore = data.hasMore;
      }
    } catch (e) { if (id === requestId.current) setError((e as Error).message); }
    finally {
      // The grid lays out once, with every page in hand, rather than once per page.
      if (id === requestId.current && list !== start.items) { setItems(list); setMore(hasMore); }
      paging.current = false; setLoadingMore(false);
    }
  }, [fetchResults]);
  // Resolves when the loading it joined has finished, whether or not it reached the index.
  const reach = useCallback((index: number) => {
    reachTarget.current = Math.max(reachTarget.current, index);
    reaching.current ??= loadThrough().finally(() => { reaching.current = null; reachTarget.current = -1; });
    return reaching.current;
  }, [loadThrough]);
  const changeSelected = async (index: number) => { if (index < items.length) setSelected(index); else if (await loadMore()) setSelected(index); };
  const reset = () => { clearSearch(); setFilters(defaults); window.scrollTo({ top: 0 }); };
  useEffect(() => { window.scrollTo({ top: 0 }); }, [filters, submitted, queryMode, similar, upload]);
  // Image searches are answered by a ranked grid, wherever they start.
  const findSimilar = useCallback((id: string) => { clearSearch(); setPicked(null); setSelected(null); setView('grid'); setSimilar(id); setMode('visual'); }, [clearSearch]);
  const searchWithImage = useCallback((file: File) => {
    if (!file.type.startsWith('image/') && !/\.(heic|heif)$/i.test(file.name)) { setError('Choose an image file to search.'); return; }
    if (file.size > UPLOAD_LIMIT) { setError(`Choose an image smaller than ${UPLOAD_LIMIT / 1024 / 1024} MB.`); return; }
    clearSearch(); setPanel(null); setUpload(file); setMode('visual'); setSelected(null); setPicked(null); setView('grid');
  }, [clearSearch]);
  // A lifted map image follows the pointer until it is let go, and finds similar images if that is on the search bar.
  const carry = (id: string | null, x: number, y: number, dropped: boolean) => {
    const over = !!id && nearSearch(y);
    setDragging(!!id && !dropped); setOverSearch(over && !dropped); setCarried(id && !dropped ? { id, x, y } : null);
    if (over && dropped) findSimilar(id!);
    return over;
  };

  const expanded = narrow ? drawer : sidebar;
  const appRef = useRef<HTMLDivElement>(null);
  const sidebarButton = useRef<HTMLButtonElement>(null);
  const columns = useRef<Animation | null>(null);
  // In a wide window the sidebar's column slides open or shut, and the grid lays out once for where it is heading,
  // with each tile moving there in step. Opened over the grid, the sidebar takes focus, and gives it back when Escape
  // closes it. Shut with the keyboard from inside, it leaves focus on its button rather than nowhere.
  const toggleSidebar = () => {
    if (expanded && document.activeElement?.closest('#sidebar')) sidebarButton.current?.focus();
    if (narrow) {
      flushSync(() => setDrawer(!drawer));
      if (!drawer) document.querySelector<HTMLElement>('#sidebar [role="treeitem"][tabindex="0"]')?.focus();
      return;
    }
    const app = appRef.current!, motion = slowMotion();
    const from = getComputedStyle(app).gridTemplateColumns;
    columns.current?.cancel();
    flushSync(() => setSidebar(!sidebar));
    if (!motion) return;
    const to = getComputedStyle(app).gridTemplateColumns;
    let settle = () => {};
    galleryRef.current?.glide(new Promise(done => { settle = () => done(null); }));
    const animation = columns.current = app.animate({ gridTemplateColumns: [from, to] }, motion);
    animation.finished.then(settle, settle);
  };
  // Cmd or Ctrl and B opens or closes the sidebar, as in editors. In a text field Ctrl and B keeps moving the cursor
  // back, as it does across the Mac.
  useEffect(() => {
    if (!ready) return;
    const key = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'b' || (typing(e.target) && !e.metaKey)) return;
      e.preventDefault();
      toggleSidebar();
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  });
  const closeDrawer = () => { if (narrow && drawer) { flushSync(() => setDrawer(false)); sidebarButton.current?.focus(); } };
  const chooseFolder = (path: string) => { closeDrawer(); setFilters(f => ({ ...f, folder: path })); };
  useEffect(() => {
    if (!narrow || !drawer) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setDrawer(false); sidebarButton.current?.focus(); } };
    // Its own button closes it on the click that follows.
    const point = (e: PointerEvent) => { if (!(e.target as Element).closest('#sidebar, dialog') && !sidebarButton.current?.contains(e.target as Node)) setDrawer(false); };
    addEventListener('keydown', key); addEventListener('pointerdown', point);
    return () => { removeEventListener('keydown', key); removeEventListener('pointerdown', point); };
  }, [narrow, drawer]);
  const showFolder = (path: string) => { setSelected(null); setPicked(null); clearSearch(); setView('grid'); setFilters(f => ({ ...f, folder: path })); };
  useEffect(() => {
    const paste = (e: ClipboardEvent) => { const file = Array.from(e.clipboardData?.files || []).find(f => f.type.startsWith('image/')); if (file && ready) { e.preventDefault(); searchWithImage(file); } };
    // Slash, or Cmd or Ctrl and K, goes to the search bar from anywhere but a text field. A viewer or panel over it
    // closes first, since searching replaces what it shows; flushSync lets it hand focus back before the bar takes it.
    const keyboard = (e: KeyboardEvent) => {
      // Cmd or Ctrl and R reloads, which rescans. The Mac window's View menu takes the key before the page does, but
      // the Windows and Linux windows leave it to the page.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'r') { e.preventDefault(); location.reload(); return; }
      const slash = e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !typing(e.target);
      const command = (e.metaKey || e.ctrlKey) && e.key === 'k';
      const input = searchRef.current;
      // Z undoes typing in a text field, but in the search bar only once it no longer holds the search shown.
      const undo = (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'z';
      const editing = typing(e.target) && !(e.target === input && input?.value === searches.current.shown.text);
      if (undo && !editing && stepSearch(!e.shiftKey)) { e.preventDefault(); return; }
      if (!(slash || command) || !input) return;
      e.preventDefault();
      flushSync(() => { setSelected(null); setPicked(null); setPanel(null); });
      input.focus(); input.select();
    };
    window.addEventListener('paste', paste); window.addEventListener('keydown', keyboard);
    return () => { window.removeEventListener('paste', paste); window.removeEventListener('keydown', keyboard); };
  }, [searchWithImage, stepSearch, ready]);
  const filtered = isFiltered(filters);
  // The folder is chosen in the sidebar, so the Filters button is marked only for what its panel sets.
  const filterPanelOn = isFiltered({ ...filters, folder: defaults.folder });
  const searching = !!submitted || !!similar || !!upload;
  // A search that failed because visual search is not set up offers to set it up, or try again, instead of retrying.
  const offerSetup = searching && (condition === 'off' || condition === 'failed');
  const setUpLabel = condition === 'failed' ? 'Try again' : SET_UP;
  // After a search that needed it, the grid offers to set up visual search itself: beside the error, or where the
  // results would be.
  const gridOffersSetUp = offerSetup && (!!error || (!loading && !items.length && queryMode === 'name'));
  // The map says so itself while it waits for visual search.
  const [mapWaiting, setMapWaiting] = useState(false);
  const [uploadUrl, setUploadUrl] = useState('');
  useEffect(() => { if (!upload) { setUploadUrl(''); return; } const url = URL.createObjectURL(upload); setUploadUrl(url); return () => URL.revokeObjectURL(url); }, [upload]);
  const reference = similar ? imageUrl(similar) : uploadUrl;
  // A dropped HEIC can be searched but not drawn by most browsers; it then shows as a generic image.
  const [referenceFailed, setReferenceFailed] = useState(false);
  useEffect(() => setReferenceFailed(false), [reference]);
  // The timeline belongs to the date-ordered grid; it is kept through live refreshes and dropped when the filters change.
  // It waits for the dated list after a search is cleared, since it places itself by the first month's heading.
  const [timeline, setTimeline] = useState<{ key: string; data: TimelineData } | null>(null);
  const timelineKey = JSON.stringify({ root, ...filterParams(filters) });
  useEffect(() => {
    if (!ready || mapped || searching) return;
    const controller = new AbortController();
    request<TimelineData>(`/api/timeline?${new URLSearchParams({ ...filterParams(filters), zone: Intl.DateTimeFormat().resolvedOptions().timeZone })}`, { signal: controller.signal })
      .then(data => setTimeline({ key: timelineKey, data }))
      .catch(e => { if (e.name !== 'AbortError') setTimeline(null); });
    return () => controller.abort();
  }, [ready, mapped, searching, timelineKey, revision, live]); // eslint-disable-line react-hooks/exhaustive-deps
  const timelineShown = !!timeline && timeline.key === timelineKey && !mapped && !searching && dated && !!items.length && timeline.data.months.length > 1 && timeline.data.total > TIMELINE_MIN;
  const scan = library?.scan;
  const scanBusy = scan?.state === 'scanning';
  // While new results load, the map keeps lighting the previous matches instead of flashing back to everything.
  const lastHighlight = useRef<string[] | null>(null);
  // The map lights every match, so it loads the pages the grid would only load on scrolling.
  const loadingMatches = mapped && searching && more && !error;
  useEffect(() => { if (loadingMatches && !loading) void reach(total - 1); }, [loadingMatches, loading, total, reach]);
  const highlight = useMemo(() => { if (!searching) lastHighlight.current = null; else if (!loading && !loadingMatches) lastHighlight.current = items.map(item => item.id); return lastHighlight.current; }, [searching, loading, loadingMatches, items]);
  const asked: Asked = similar || upload ? 'image' : queryMode === 'visual' ? 'words' : queryMode === 'name' ? 'name' : 'nothing';
  // Visual results only come from prepared images, so the line says how many are. While more are being prepared, the
  // status line beside it already does.
  const partial = queryMode === 'visual' || similar || upload ? search && search.state !== 'indexing' && search.indexed < search.total && `${search.indexed.toLocaleString()} of ${search.total.toLocaleString()} prepared` : '';
  const showing = loading || loadingMatches ? 'Finding images' : error && !items.length ? 'No results' : countLabel(asked, mapped, total, items.length, countNoun(library));
  // Each filter that is on is named after the count it narrows, on the button that takes it off again: the Filters
  // panel's, and the folder while the sidebar that marks it is shut.
  const applied = ([[expanded ? '' : fileName(filters.folder), 'Show all folders', { folder: defaults.folder }], [filters.type && typeLabel(filters.type), 'Show all types', { type: defaults.type }], [rangeLabel(filters), 'Show all dates', { range: defaults.range, from: defaults.from, to: defaults.to }]] as [string, string, Partial<Filters>][]).filter(([label]) => label);
  const unfilter = (off: Partial<Filters>) => { setFilters(f => ({ ...f, ...off })); ('folder' in off ? sidebarButton : anchors.filters).current?.focus(); };
  const gathering = scanBusy && !library?.counts.images;
  // Progress is estimated here, where the status always arrives, so the grid's and the map's bars agree, and the map has
  // them the moment it opens.
  const scanProgress = useEstimate(scanBusy && scan?.changed ? `scan:${root}` : '', scan?.done ?? 0, scan?.changed ?? 0);
  const searchProgress = useEstimate(search?.state === 'downloading' ? 'download' : search?.state === 'indexing' ? `index:${root}` : '', search?.state === 'downloading' ? search.received ?? 0 : search?.indexed ?? 0, search?.state === 'downloading' ? search.size ?? 0 : search?.total ?? 0);
  return <div ref={appRef} className={mapped && ready ? 'app map-view' : 'app'} data-sidebar={(ready && expanded) || undefined} onDragEnter={e => { if (ready && droppable(e)) { e.preventDefault(); dragDepth.current++; setDragging(true); } }} onDragOver={e => { if (!ready || !droppable(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setOverSearch(nearSearch(e.clientY)); }} onDragLeave={() => { dragDepth.current--; if (dragDepth.current <= 0) { setDragging(false); setOverSearch(false); } }} onDrop={e => { if (!ready) return; e.preventDefault(); dragDepth.current = 0; setDragging(false); setOverSearch(false); if (!nearSearch(e.clientY)) return; const id = draggedImage(e.dataTransfer); const file = e.dataTransfer.files[0]; if (IMAGE_ID.test(id)) findSimilar(id); else if (file) searchWithImage(file); }}>
    <header ref={headerRef} className="header" data-welcome={(status && !folder) || undefined}>
      {ready && <div className="header-start">
        {library && <button ref={sidebarButton} className="icon-button side-toggle" aria-label={expanded ? 'Hide sidebar' : 'Show sidebar'} title={expanded ? 'Hide sidebar' : 'Show sidebar'} aria-keyshortcuts="Meta+B Control+B" aria-controls="sidebar" aria-expanded={expanded} onClick={toggleSidebar}><PanelLeft /></button>}
        <button ref={anchors.folder} className="text-button open-folder" title={`${folder.path}. Choose another folder`} aria-haspopup="dialog" aria-expanded={panel === 'folder'} onClick={() => setPanel('folder')}><FolderOpen /><span>{folder.name}</span><ChevronDown /></button>
      </div>}
      <button className="wordmark" onClick={reset} aria-label={`${APP_NAME}, show every image`}><Lockup /><Mark className="compact-mark" /></button>
      {ready && <form ref={anchors.search} className="search" data-drop={overSearch ? 'over' : dragging ? 'ready' : undefined} role="search" onSubmit={e => { e.preventDefault(); setSimilar(''); setUpload(null); setAskedMode(effectiveMode); setSubmitted(query.trim()); }}>
        {reference && !referenceFailed ? <img className="search-reference" src={reference} alt="Image you are matching" onError={() => setReferenceFailed(true)} /> : reference ? <ImageIcon aria-label="Image you are matching" /> : <Search />}<label className="sr-only" htmlFor="search">Search images</label><input ref={searchRef} id="search" aria-keyshortcuts="/ Meta+K Control+K" value={query} placeholder={dragging ? 'Drop an image to find similar' : similar || upload ? 'Similar images' : effectiveMode === 'visual' ? 'Describe an image, or drop one' : 'Search file names'} onChange={e => setQuery(e.target.value)} />
        {(query || searching) && <button className="icon-button" type="button" aria-label="Clear search" onClick={clearSearch}><X /></button>}
        <button className="icon-button" type="button" aria-label="Search options" title="Search options" aria-haspopup="dialog" aria-expanded={panel === 'search'} onClick={() => setPanel('search')}><ChevronDown /></button>
      </form>}
      <div className="header-actions">{ready && <div className="view-switch" role="group" aria-label="View"><button className="text-button" aria-pressed={!mapped} aria-label="Grid" title="Grid" onClick={() => setView('grid')}><LayoutGrid /><span>Grid</span></button><button className="text-button" aria-pressed={mapped} aria-label="Map" title="Map by appearance" onClick={() => setView('map')}><ChartScatter /><span>Map</span></button></div>}{ready && <button ref={anchors.filters} className={filterPanelOn ? 'icon-button filter-on' : 'icon-button'} aria-label={filterPanelOn ? 'Filters, on' : 'Filters'} title={filterPanelOn ? 'Filters are on' : 'Filters'} aria-expanded={panel === 'filters'} onClick={() => setPanel('filters')}><SlidersHorizontal /></button>}<button className="icon-button" aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'} title={theme === 'light' ? 'Dark mode' : 'Light mode'} onClick={switchTheme}>{theme === 'light' ? <Sun /> : <Moon />}</button></div>
    </header>
    {ready && <div className="library-meta">{library && condition && <Activity library={library} condition={condition} size={status!.model.size} below={{ scan: !!gathering, search: condition === 'failed' ? mapped || gridOffersSetUp : mapped && mapWaiting, setUp: mapped || gridOffersSetUp }} onSetUp={setUpSearch} />}<p className="showing"><span aria-live="polite">{showing}</span>{searching && !loading && partial && <span>{` (${partial})`}</span>}{applied.map(([label, clear, off], i) => <span key={clear} className="filter">{i === 0 && <span aria-hidden="true">{': '}</span>}<button className="text-button filter-token" title={clear} aria-label={`${label}. ${clear}`} onClick={() => unfilter(off)}><span>{label}</span><X /></button></span>)}</p></div>}
    {ready && library && <Sidebar folder={filters.folder} root={root} revision={library.revision} counts={counts?.root === root ? counts.folders : null} noun={countNoun(library)} library={library} version={status!.version} open={expanded} onFolder={chooseFolder} />}
    <main aria-busy={loading} data-timeline={timelineShown || undefined}>
      {offline && <div className="notice error" role="alert"><span>{APP_NAME} is not responding. If you quit it or closed its Terminal window, start it again.</span><button className="text-button secondary" onClick={refreshStatus}>Retry</button></div>}
      {status && !folder ? <div className="empty welcome"><Mark className="welcome-mark" /><h1>Choose a folder of images</h1><p>{APP_NAME} shows every image inside it, including subfolders, and keeps its own cache. Your files are never changed.</p>{status.platform === 'darwin' && !status.photos && <p>Apple Photos libraries are skipped. Export photos to a folder to include them.</p>}<FolderChooser status={status} offerSetup={!status.model.present} onOpened={applyStatus} onSetUp={setUpSearch} /></div>
      : !ready ? <div className="skeleton" aria-label="Loading images">{Array.from({ length: 5 }, (_, i) => <span key={i} />)}</div>
      : mapped ? <Embedding key={root} noun={countNoun(library)} root={root} filters={filters} highlight={highlight} search={library!.search} condition={condition!} model={status!.model} revision={revision + live} filtered={filtered} searching={searching} onOpen={setPicked} onSimilar={findSimilar} onCarry={carry} progress={searchProgress} onSetUp={setUpSearch} onReset={reset} onWaiting={setMapWaiting} ref={mapRef} /> : <>
      {scan?.state === 'error' && <div className="notice error" role="alert"><span>{scan.error}{library!.counts.images ? ' Showing the images from the last scan.' : ''}</span><button className="text-button secondary" onClick={() => setPanel('folder')}>Choose folder</button></div>}
      {error && <div className="notice error" role="alert"><span>{error}</span>{offerSetup ? <button className="text-button secondary" onClick={() => { clearSearch(); setError(''); void setUpSearch(); }}>{setUpLabel}</button> : <button className="text-button secondary" onClick={() => setRevision(r => r + 1)}>Retry</button>}</div>}
      {loading && !items.length ? <div className="skeleton" aria-label="Loading images">{Array.from({ length: 5 }, (_, i) => <span key={i} />)}</div>
      : !items.length && !error ? (queryMode === 'name' && condition && !visualReady ? <div className="empty"><h1>No file names match</h1><p>{condition === 'starting' ? 'Searching by description works once visual search is ready. Its progress shows above.' : condition === 'failed' ? `${searchWork(search!)?.label}. Try again to find images by describing them.` : `${SET_UP} to find images by describing them.`}</p>{condition === 'starting' ? <button className="text-button secondary" onClick={clearSearch}>Clear search</button> : <button className="text-button primary" onClick={() => { clearSearch(); void setUpSearch(); }}>{setUpLabel}</button>}</div>
        : searching || filtered ? <div className="empty"><h1>No images here</h1><p>Try another search, or widen the folder, type or date filters.</p><button className="text-button secondary" onClick={reset}>Clear search and filters</button></div>
        : gathering ? <div className="empty"><h1>Gathering your images</h1><p>{scan?.changed ? `Reading ${scan.done?.toLocaleString()} of ${plural(scan.changed, 'file')}. Images appear as they are found.` : scan?.found ? `${plural(scan.found, 'file')} found so far.` : 'Looking through this folder and its subfolders.'}</p>{scanProgress.left && <p>{scanProgress.left}</p>}<div className="empty-progress"><Progress value={scanProgress.value} label="Reading images" steady /></div></div>
        : <div className="empty"><h1>No images or videos in this folder</h1><p>{APP_NAME} found nothing here it can read. Hidden folders are skipped.</p><button className="text-button secondary" onClick={() => setPanel('folder')}>Choose another folder</button></div>)
      : <Gallery ref={galleryRef} items={items} sections={dated} onOpen={setSelected} />}
      {timelineShown && <Timeline data={timeline.data} loaded={items.length} gallery={galleryRef} header={headerRef} onReach={reach} />}
      {more && !loading && <div className="load-more" ref={sentinel} aria-live="polite">{loadingMore ? 'Loading…' : ''}</div>}
      </>}
    </main>
    {panel === 'filters' && <FilterPanel filters={filters} anchor={anchor('filters')} onApply={setFilters} onClose={() => setPanel(null)} />}
    {panel === 'folder' && status && <FolderPanel status={status} anchor={anchor('folder')} onOpened={applyStatus} onClose={() => setPanel(null)} />}
    {panel === 'search' && status && <SearchMenu mode={effectiveMode} condition={condition} library={library} model={status.model} anchor={anchor('search')} onMode={next => { setMode(next); if (submitted) setAskedMode(next); }} onSetUp={() => { setMode('visual'); void setUpSearch(); }} onUpload={() => uploadRef.current?.click()} onClose={() => setPanel(null)} />}
    {selected !== null && items[selected] && <Viewer items={items} index={selected} onChange={changeSelected} total={total} hasMore={more} loadingMore={loadingMore} pageError={error} rootName={folder?.name ?? ''} platform={status?.platform ?? ''} filters={filters} photos={!!folder?.photos} onClose={() => setSelected(null)} onSimilar={visualReady ? findSimilar : null} onFolder={showFolder} />}
    {picked && <Viewer items={[picked]} index={0} onArrow={(id, key) => mapRef.current?.towards(id, key)} home={id => mapRef.current?.place(id) ?? null} onChange={() => {}} total={1} hasMore={false} loadingMore={false} pageError="" rootName={folder?.name ?? ''} platform={status?.platform ?? ''} filters={filters} photos={!!folder?.photos} onClose={() => setPicked(null)} onSimilar={visualReady ? findSimilar : null} onFolder={showFolder} />}
    {carried && <img className="carried" src={imageUrl(carried.id)} alt="" style={{ left: carried.x, top: carried.y }} />}
    <input className="sr-only" ref={uploadRef} type="file" accept="image/*,.heic,.heif" aria-label="Image to match" tabIndex={-1} onChange={e => { if (e.target.files?.[0]) searchWithImage(e.target.files[0]); e.target.value = ''; }} />
  </div>;
}
