/**
 * Team-Datenschicht: gemeinsamer Warenkorb über Firebase.
 *
 * - Anmeldung erfolgt anonym und unsichtbar (kein Login-Dialog, kein Passwort).
 *   Sie dient nur dazu, jedem Gerät eine stabile Kennung zu geben, damit die
 *   Regeln durchsetzen können: jeder darf nur seine eigenen Positionen ändern.
 * - Der Name wird lokal im Browser gespeichert (localStorage), also einmal pro
 *   Gerät eingegeben und danach behalten.
 * - Eine "Bestellrunde" ist standardmäßig der heutige Tag. Wer die Seite
 *   aufruft, landet damit automatisch in derselben Runde wie die Kollegen,
 *   und am nächsten Tag ist der Warenkorb von allein wieder leer.
 */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js';
import {
  getAuth,
  signInAnonymously,
} from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-auth.js';
import {
  getFirestore,
  doc,
  collection,
  setDoc,
  deleteDoc,
  getDoc,
  getDocs,
  deleteField,
  onSnapshot,
  serverTimestamp,
  increment,
} from 'https://www.gstatic.com/firebasejs/11.1.0/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

const NAME_KEY = 'losteria.userName';

let db = null;
let uid = null;
let roundId = null;
let unsubRound = null;
let unsubItems = null;

/** Öffentlicher Zustand der Team-Schicht. */
export const team = {
  ready: false,
  uid: null,
  roundId: null,
  error: null,
};

/* ---------------- Name (pro Gerät gespeichert) ---------------- */

export function getStoredName() {
  try {
    const n = localStorage.getItem(NAME_KEY);
    return n && n.trim() ? n.trim() : null;
  } catch {
    return null;
  }
}

export function setStoredName(name) {
  try {
    localStorage.setItem(NAME_KEY, String(name).trim());
  } catch {
    /* privater Modus o. Ä. – dann gilt der Name nur für diese Sitzung */
  }
}

/* ---------------- Bestellrunde ---------------- */

/** Wechselt die Runde (z. B. beim Gruppenwechsel). */
export function setRoundId(id) {
  roundId = id;
  team.roundId = id;
}

/* ---------------- Gruppen-Stammdaten ---------------- */

/**
 * Name und Löschzustand einer Gruppe liegen in einem eigenen Dokument
 * unterhalb von "rounds" – also nicht in der Tagesrunde. Nur so bleiben sie
 * über Tage hinweg erhalten und gelten für alle.
 */
function metaRef(groupId) {
  return doc(db, 'rounds', groupId);
}

export async function getGroupMeta(groupId) {
  try {
    const snap = await getDoc(metaRef(groupId));
    return snap.exists() ? snap.data() : {};
  } catch (err) {
    console.error('Gruppendaten nicht lesbar:', err);
    return {};
  }
}

export async function setGroupMeta(groupId, patch) {
  await setDoc(metaRef(groupId), patch, { merge: true });
}

/* ---------------- Gruppenverzeichnis ---------------- */

/**
 * Ein einzelnes Dokument listet alle Gruppen. Dadurch sieht jeder im Menü
 * sämtliche Gruppen und braucht keinen Link mehr, um beizutreten.
 * Es liegt unter "rounds", damit die vorhandenen Zugriffsregeln greifen.
 */
const DIRECTORY_ID = '_verzeichnis';

function directoryRef() {
  return doc(db, 'rounds', DIRECTORY_ID);
}

/** Liefert { gruppenId: { name } } – fehlerhafte Einträge werden übersprungen. */
export async function getGroupDirectory() {
  try {
    const snap = await getDoc(directoryRef());
    const data = snap.exists() ? snap.data() : {};
    const raw = data.groups && typeof data.groups === 'object' ? data.groups : {};
    const out = {};
    for (const [id, eintrag] of Object.entries(raw)) {
      if (!eintrag || typeof eintrag !== 'object') continue;
      out[id] = { name: typeof eintrag.name === 'string' ? eintrag.name : '' };
    }
    return out;
  } catch (err) {
    console.error('Gruppenverzeichnis nicht lesbar:', err);
    return null; // null = unbekannt, damit die App auf die lokale Liste ausweicht
  }
}

/** Trägt eine Gruppe ins Verzeichnis ein bzw. aktualisiert ihren Namen. */
export async function registerGroup(groupId, name) {
  await setDoc(
    directoryRef(),
    { groups: { [groupId]: { name: name || '' } } },
    { merge: true }
  );
}

/** Nimmt eine Gruppe aus dem Verzeichnis. */
export async function unregisterGroup(groupId) {
  await setDoc(
    directoryRef(),
    { groups: { [groupId]: deleteField() } },
    { merge: true }
  );
}

/* ---------------- Favoriten ---------------- */

/**
 * Favoriten hängen am eingetragenen Namen, nicht am Gerät – dadurch hat man
 * am Rechner und am Handy dieselben. Alles liegt in einem Dokument unterhalb
 * von "rounds", damit die vorhandenen Zugriffsregeln greifen.
 */
const FAVORITES_ID = '_favoriten';

function favoritesRef() {
  return doc(db, 'rounds', FAVORITES_ID);
}

export async function getFavorites(nameKey) {
  try {
    const snap = await getDoc(favoritesRef());
    const data = snap.exists() ? snap.data() : {};
    const alle = data.byName && typeof data.byName === 'object' ? data.byName : {};
    const eintrag = alle[nameKey];
    return eintrag && Array.isArray(eintrag.items) ? eintrag.items : [];
  } catch (err) {
    console.error('Favoriten nicht lesbar:', err);
    return null; // null = unbekannt (Unterschied zu "keine vorhanden")
  }
}

export async function setFavorites(nameKey, displayName, items) {
  await setDoc(
    favoritesRef(),
    { byName: { [nameKey]: { name: displayName, items } } },
    { merge: true }
  );
}

/* ---------------- Ansicht (Hell/Dunkel, Transparenz) ---------------- */

/**
 * Hängt wie die Favoriten am Namen, damit Rechner und Handy gleich aussehen.
 * Eigenes Dokument unter "rounds" – die vorhandenen Zugriffsregeln greifen.
 */
const PREFS_ID = '_einstellungen';

function prefsRef() {
  return doc(db, 'rounds', PREFS_ID);
}

/** Liefert die gespeicherte Ansicht oder null, wenn es (noch) keine gibt. */
export async function getPrefs(nameKey) {
  try {
    const snap = await getDoc(prefsRef());
    const data = snap.exists() ? snap.data() : {};
    const alle = data.byName && typeof data.byName === 'object' ? data.byName : {};
    const eintrag = alle[nameKey];
    return eintrag && eintrag.prefs && typeof eintrag.prefs === 'object'
      ? eintrag.prefs
      : null;
  } catch (err) {
    console.error('Ansicht nicht lesbar:', err);
    return null;
  }
}

export async function setPrefs(nameKey, displayName, prefs) {
  await setDoc(
    prefsRef(),
    { byName: { [nameKey]: { name: displayName, prefs } } },
    { merge: true }
  );
}

/** Entfernt alle Positionen einer Runde (beim Löschen einer Gruppe). */
export async function wipeRound(targetRoundId) {
  const snap = await getDocs(collection(db, 'rounds', targetRoundId, 'items'));
  await Promise.all(snap.docs.map((d) => deleteDoc(d.ref)));
  return snap.size;
}

/* ---------------- Start ---------------- */

/**
 * Startet die Team-Schicht. Wirft, wenn Firebase nicht erreichbar ist –
 * die App läuft dann im Einzelbetrieb weiter.
 */
export async function initTeam(initialRoundId) {
  const app = initializeApp(firebaseConfig);
  const auth = getAuth(app);
  db = getFirestore(app);

  const cred = await signInAnonymously(auth);
  uid = cred.user.uid;
  roundId = initialRoundId;

  team.ready = true;
  team.uid = uid;
  team.roundId = roundId;
  return { uid, roundId };
}

function roundRef() {
  return doc(db, 'rounds', roundId);
}

function itemsRef() {
  return collection(db, 'rounds', roundId, 'items');
}

/**
 * Eine Position gehört genau einer Person, einem Artikel und einer
 * Zusammenstellung. Gleiches Gericht mit anderen Extras = eigene Position.
 */
function itemKey(articleId, variant) {
  return variant
    ? `${uid}__${articleId}__${variant}`
    : `${uid}__${articleId}`;
}

function itemRefByKey(key) {
  return doc(db, 'rounds', roundId, 'items', key);
}

/**
 * Abonniert die Runde: gemeinsame Einstellungen (Rabatt/Marken) und alle
 * Positionen. Die Rückrufe feuern bei jeder Änderung – auch von anderen.
 */
export function subscribe({ onShared, onItems, onError }) {
  unsubRound = onSnapshot(
    roundRef(),
    (snap) => {
      const d = snap.exists() ? snap.data() : {};
      onShared({
        discountActive: !!d.discountActive,
        marksTotal: Number(d.marksTotal) || 0,
        marksByUid: d.marksByUid && typeof d.marksByUid === 'object' ? d.marksByUid : {},
        // Anruf erledigt? { at, name, by } – null, solange niemand bestellt hat
        ordered: d.ordered && typeof d.ordered === 'object' ? d.ordered : null,
        // Abholzeitpunkt in Millisekunden seit 1970; 0 = keiner gesetzt
        pickupAt: Number(d.pickupAt) || 0,
        // Anzeigename der Gruppe – damit Beitretende ihn auch sehen
        groupName: typeof d.groupName === 'string' ? d.groupName : '',
      });
    },
    onError
  );

  unsubItems = onSnapshot(
    itemsRef(),
    (snap) => {
      const items = [];
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        const qty = Number(d.qty) || 0;
        if (qty <= 0) return;
        items.push({
          key: docSnap.id,
          articleId: d.articleId,
          name: d.name || '',
          // price ist der Stückpreis einschließlich gewählter Extras
          price: Number(d.price) || 0,
          basePrice: Number(d.basePrice ?? d.price) || 0,
          options: Array.isArray(d.options) ? d.options : [],
          note: typeof d.note === 'string' ? d.note : '',
          image: d.image || null,
          qty,
          uid: d.uid,
          userName: d.userName || 'Ohne Namen',
          mine: d.uid === uid,
        });
      });
      onItems(items);
    },
    onError
  );
}

export function unsubscribe() {
  if (unsubRound) unsubRound();
  if (unsubItems) unsubItems();
  unsubRound = null;
  unsubItems = null;
}

/* ---------------- Änderungen ---------------- */

/**
 * Legt einen Artikel in den gemeinsamen Warenkorb (bzw. erhöht die Menge).
 * config = { options: [{name, price}], unitPrice, variant }
 */
export async function addItem(article, userName, config) {
  const options = (config && config.options) || [];
  const unitPrice =
    config && typeof config.unitPrice === 'number'
      ? config.unitPrice
      : article.price;
  const variant = (config && config.variant) || '';

  await setDoc(
    itemRefByKey(itemKey(article.id, variant)),
    {
      articleId: article.id,
      name: article.name,
      price: unitPrice,
      basePrice: article.price,
      options,
      note: (config && config.note) || '',
      image: article.image ? article.image.thumb : null,
      uid,
      userName,
      qty: increment(1),
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );
}

/** Setzt die Menge einer eigenen Position; 0 entfernt sie. */
export async function setQtyByKey(key, qty) {
  if (qty <= 0) {
    await deleteDoc(itemRefByKey(key));
    return;
  }
  await setDoc(
    itemRefByKey(key),
    { qty, updatedAt: serverTimestamp() },
    { merge: true }
  );
}

/** Ändert die Notiz an einer Position. */
export async function setNote(key, note) {
  await setDoc(
    itemRefByKey(key),
    { note: String(note || ''), updatedAt: serverTimestamp() },
    { merge: true }
  );
}

/**
 * Entfernt eine Position anhand ihrer Dokument-Kennung. Auch fremde – damit
 * Tippfehler und Positionen abwesender Kollegen aufgeräumt werden können.
 */
export async function deleteItemByKey(key) {
  await deleteDoc(doc(db, 'rounds', roundId, 'items', key));
}

/** Entfernt alle eigenen Positionen. */
export async function clearMine(items) {
  const mine = items.filter((i) => i.mine);
  await Promise.all(mine.map((i) => deleteDoc(itemRefByKey(i.key))));
}

/** Aktualisiert den Namen an allen eigenen Positionen (nach Namenswechsel). */
export async function renameMyItems(items, newName) {
  const mine = items.filter((i) => i.mine);
  await Promise.all(
    mine.map((i) =>
      setDoc(itemRefByKey(i.key), { userName: newName }, { merge: true })
    )
  );
}

/** Ändert die gemeinsamen Einstellungen (Rabatt, Marken). */
export async function setShared(patch) {
  await setDoc(roundRef(), patch, { merge: true });
}
