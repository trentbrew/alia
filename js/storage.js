// Cross-browser alias storage: backed by the `com.trentbrew.windowbar` native
// host (`$XDG_CONFIG_HOME/alia/aliases.json`) so Chromium, Brave, and other
// browsers share the same aliases, with IndexedDB kept as a local mirror /
// fallback when native messaging is unavailable.
const HOST_NAME = 'com.trentbrew.windowbar';

function sendHost(message) {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendNativeMessage) {
      resolve(null);
      return;
    }
    try {
      chrome.runtime.sendNativeMessage(HOST_NAME, message, (response) => {
        if (chrome.runtime.lastError || !response || response.ok !== true) {
          resolve(null);
          return;
        }
        resolve(response);
      });
    } catch {
      resolve(null);
    }
  });
}

class AliasStorage {
  constructor() {
    this.dbName = 'AliaDB';
    this.storeName = 'aliases';
    this.db = null;
    this.initializeDB();
  }

  initializeDB() {
    if (this.db) return Promise.resolve(this.db);
    if (this._initPromise) return this._initPromise;
    this._initPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1);

      request.onerror = (event) => {
        console.error('IndexedDB error:', event.target.error);
        this._initPromise = null;
        reject(event.target.error);
      };

      request.onsuccess = (event) => {
        this.db = event.target.result;
        resolve(this.db);
      };

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: 'alias' });
        }
      };
    });
    return this._initPromise;
  }

  async _idbGetAll() {
    await this.initializeDB();
    return new Promise((resolve) => {
      const transaction = this.db.transaction([this.storeName]);
      const store = transaction.objectStore(this.storeName);
      const request = store.getAll();

      request.onsuccess = () => {
        const result = {};
        request.result.forEach((item) => {
          result[item.alias] = item.url;
        });
        resolve(result);
      };

      request.onerror = () => resolve({});
    });
  }

  async _idbSet(alias, url) {
    await this.initializeDB();
    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([this.storeName], 'readwrite');
      const store = transaction.objectStore(this.storeName);
      const request = store.put({ alias, url });

      request.onsuccess = () => resolve();
      request.onerror = (event) => {
        console.error('Error setting alias:', event.target.error);
        reject(event.target.error);
      };
    });
  }

  async _idbRemove(alias) {
    await this.initializeDB();
    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([this.storeName], 'readwrite');
      const store = transaction.objectStore(this.storeName);
      const request = store.delete(alias);

      request.onsuccess = () => resolve();
      request.onerror = (event) => {
        console.error('Error removing alias:', event.target.error);
        reject(event.target.error);
      };
    });
  }

  async _idbClear() {
    await this.initializeDB();
    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([this.storeName], 'readwrite');
      const store = transaction.objectStore(this.storeName);
      const request = store.clear();

      request.onsuccess = () => resolve();
      request.onerror = (event) => {
        console.error('Error clearing storage:', event.target.error);
        reject(event.target.error);
      };
    });
  }

  async _idbReplaceAll(aliases) {
    await this.initializeDB();
    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([this.storeName], 'readwrite');
      const store = transaction.objectStore(this.storeName);
      store.clear();
      for (const [alias, url] of Object.entries(aliases)) {
        store.put({ alias, url });
      }
      transaction.oncomplete = () => resolve();
      transaction.onerror = (event) => reject(event.target.error);
    });
  }

  async set(alias, url) {
    await this._idbSet(alias, url);
    await sendHost({ type: 'aliases.set', alias, url });
  }

  async get(alias) {
    const all = await this.getAll();
    return all[alias];
  }

  async getAll() {
    const hostRes = await sendHost({ type: 'aliases.get' });
    if (hostRes && hostRes.aliases && typeof hostRes.aliases === 'object') {
      let aliases = hostRes.aliases;
      if (Object.keys(aliases).length === 0) {
        const local = await this._idbGetAll().catch(() => ({}));
        if (Object.keys(local).length > 0) {
          const merged = await sendHost({ type: 'aliases.merge', aliases: local });
          if (merged?.aliases) aliases = merged.aliases;
        }
      } else {
        this._idbReplaceAll(aliases).catch(() => {});
      }
      return aliases;
    }
    return this._idbGetAll();
  }

  async remove(alias) {
    await this._idbRemove(alias);
    await sendHost({ type: 'aliases.remove', alias });
  }

  async clear() {
    await this._idbClear();
    await sendHost({ type: 'aliases.clear' });
  }
}

const aliasStorage = new AliasStorage();

export default aliasStorage;
