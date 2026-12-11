/**
 * 本地声音文件存储：把用户在设置里选中的音频按「通道:场景」存进 IndexedDB，播放时按需取回。
 *
 * 文件只属于当前浏览器（换浏览器/换设备没有文件），配置文档只记「选了本地文件」这个选择；
 * 存储不可用（隐私模式、配额不足）时所有操作静默失败，界面回退到内置音色。
 * 纯浏览器能力：不发请求、不写账本。
 */

/** 一个已保存的本地声音文件。 */
export interface StoredSoundFile {
  /** 原始文件名，界面展示用。 */
  name: string
  /** 文件字节内容。 */
  blob: Blob
}

/** 数据库名与对象仓库名：只存音频，与其他插件的存储互不干扰。 */
const DB_NAME = 'dsh-usage-stats-sound';
const STORE_NAME = 'files';
const DB_VERSION = 1;

/** 打开中的数据库连接：首次使用时建库，失败（隐私模式）记 null 不再重试。 */
let opening: Promise<IDBDatabase | null> | undefined;

/** 打开数据库；不支持 IndexedDB 或打开失败时返回 null。 */
function openDatabase(): Promise<IDBDatabase | null> {
  if (opening !== undefined) return opening;
  opening = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.addEventListener('upgradeneeded', () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      });
      request.addEventListener('success', () => resolve(request.result));
      request.addEventListener('error', () => resolve(null));
    } catch {
      resolve(null);
    }
  });
  return opening;
}

/** 在一个事务里执行操作并等它完成；任何失败都返回 null / false，不抛错。 */
async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T> | null,
): Promise<T | null> {
  const db = await openDatabase();
  if (db === null) return null;
  return new Promise((resolve) => {
    try {
      const transaction = db.transaction(STORE_NAME, mode);
      const store = transaction.objectStore(STORE_NAME);
      const request = run(store);
      if (request === null) {
        resolve(null);
        return;
      }
      request.addEventListener('success', () => resolve(request.result));
      request.addEventListener('error', () => resolve(null));
      transaction.addEventListener('abort', () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

/** 保存一个音频文件；覆盖同一键的旧文件。返回是否写入成功。 */
export async function putSoundFile(key: string, file: Blob, name: string): Promise<boolean> {
  const stored: StoredSoundFile = { name, blob: file };
  const result = await withStore<IDBValidKey>('readwrite', (store) => store.put(stored, key));
  return result !== null;
}

/** 读取一个音频文件；没有或不支持存储时返回 null。 */
export async function readSoundFile(key: string): Promise<StoredSoundFile | null> {
  const stored = await withStore<StoredSoundFile | undefined>('readonly', (store) => store.get(key));
  if (stored === undefined || stored === null || typeof stored !== 'object') return null;
  if (!(stored.blob instanceof Blob)) return null;
  return { name: typeof stored.name === 'string' ? stored.name : '', blob: stored.blob };
}

/** 读取全部已保存文件的键与文件名：设置页据此显示「上次选的文件」。 */
export async function readSoundFileNames(): Promise<Record<string, string>> {
  const keys = await withStore<IDBValidKey[]>('readonly', (store) => store.getAllKeys());
  if (keys === null) return {};
  const out: Record<string, string> = {};
  for (const key of keys) {
    if (typeof key !== 'string') continue;
    const file = await readSoundFile(key);
    if (file !== null) out[key] = file.name;
  }
  return out;
}

/** 删除一个已保存的音频文件；失败静默（界面只是看不到文件名）。 */
export async function deleteSoundFile(key: string): Promise<void> {
  await withStore<undefined>('readwrite', (store) => store.delete(key));
}
