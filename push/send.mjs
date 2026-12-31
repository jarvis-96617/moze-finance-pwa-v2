// 每小時執行：讀取各使用者在 App 裡寫好的提醒清單（users/{uid}/push/plan），到時間就推播，並自動清理超過 7 天的舊已送達紀錄防止文件膨脹。
import admin from "firebase-admin";
import webpush from "web-push";

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
webpush.setVapidDetails(process.env.VAPID_SUBJECT, process.env.VAPID_PUBLIC, process.env.VAPID_PRIVATE);
const db = admin.firestore();

const snap = await db.collectionGroup("push").get();
const users = {};
snap.forEach((d) => {
  const parentCol = d.ref.parent.parent?.parent?.id;
  const uid = d.ref.parent.parent?.id;
  if (parentCol !== "users" || !uid) return;
  (users[uid] ||= {})[d.id] = d.data();
});

const now = Date.now();
const PRUNE_CUTOFF = now - 7 * 24 * 3600e3;
let sentCount = 0;

for (const [uid, docs] of Object.entries(users)) {
  const items = docs.plan?.items || [], subs = docs.subs?.subs || {}, sent = docs.sent?.ids || {};
  const due = items.filter((i) => !sent[i.id] && Date.parse(i.at) <= now && Date.parse(i.at) > now - 48 * 3600e3);
  const prunedIds = {};
  let prunedAny = false;
  for (const [id, iso] of Object.entries(sent)) {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts) || ts >= PRUNE_CUTOFF) prunedIds[id] = iso;
    else prunedAny = true;
  }

  let sentAny = false;
  if (due.length && Object.keys(subs).length) {
    for (const item of due) {
      let ok = false;
      for (const [key, sub] of Object.entries(subs)) {
        try {
          await webpush.sendNotification(sub, JSON.stringify({ title: item.title, body: item.body, tag: item.id, url: "./index.html?src=push" }));
          ok = true;
        } catch (e) {
          if (e.statusCode === 404 || e.statusCode === 410) {
            await db.doc(`users/${uid}/push/subs`).update({ [`subs.${key}`]: admin.firestore.FieldValue.delete() });
          } else {
            console.error("push error", e.statusCode || e.message);
          }
        }
      }
      if (ok) {
        prunedIds[item.id] = new Date().toISOString();
        sentCount++;
        sentAny = true;
      }
    }
  }
  if (sentAny || prunedAny) {
    await db.doc(`users/${uid}/push/sent`).set({ ids: prunedIds });
  }
}
console.log(`done, sent ${sentCount}`);
