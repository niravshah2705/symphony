#!/usr/bin/env node
'use strict';

/**
 * remove-user — hard-delete a user's server-side data so the first-time login
 * (JIT provisioning) flow can be re-tested after the Firebase account was
 * removed from the Firebase console.
 *
 * Firebase console deletion leaves the org/settings services' Firestore rows
 * behind, and the `unique_emails` guard then makes a re-sign-in with the same
 * email fail closed with a 401. This script removes, for one email:
 *
 *   org service (namespace prefix `org_service__`, default Firestore db):
 *     users/{id} + subcollections (organizations index, personal projects)
 *     unique_emails/{email}, unique_external_subjects/{oldUid},
 *     unique_linked_identities/*, refresh_tokens/*, user_org_locks/{id},
 *     organizations/{org}/members/{id} + organizations/{org}/memberships/{mid}
 *     [optional] the orgs the user belonged to (--purge-orgs, which also drops
 *              their project_owner_index entries),
 *              email_invitation_index/{sha256(email)} (--purge-invitations)
 *   settings service (`settings_service__`): users + the same guards
 *   gateway store (`aifleet`, `aifleet__<ns>`, `aifleet_workspace_<org>`):
 *     the userProfiles/{oldUid} field of each `store` document
 *
 * Only single-collection queries, doc-path reads, and subcollection listings are
 * used, so this needs no composite Firestore indexes.
 *
 * Usage:
 *   node scripts/remove-user.js --email user@example.com [options]
 *
 * Options:
 *   --project <id>            GCP project (or GOOGLE_CLOUD_PROJECT / GCLOUD_PROJECT)
 *   --database <id>           Firestore database id (default: (default))
 *   --org-namespace <ns>      org service FIRESTORE_NAMESPACE (default: org_service)
 *   --settings-namespace <ns> settings service prefix (default: settings_service)
 *   --store-namespace <slug>  gateway STORE_NAMESPACE, if the deployment sets one
 *   --uid <firebaseUid>       old Firebase UID(s), repeatable; otherwise discovered
 *                             from unique_external_subjects
 *   --purge-orgs              also delete every organization the user was a member of
 *   --purge-invitations       also delete the email's invitation index doc
 *   --apply                   actually delete; without it the script is dry-run
 *
 * Requires repo deps installed (`npm install`) and ADC with Firestore admin on
 * the project (`gcloud auth application-default login`).
 */

const crypto = require('node:crypto');

function parseArgs(argv) {
  const opts = { emails: [], uids: [], purgeOrgs: false, purgeInvitations: false, apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--email') opts.emails.push(String(next()).trim().toLowerCase());
    else if (arg === '--uid') opts.uids.push(String(next()).trim());
    else if (arg === '--project') opts.project = next();
    else if (arg === '--database') opts.database = next();
    else if (arg === '--org-namespace') opts.orgNamespace = next();
    else if (arg === '--settings-namespace') opts.settingsNamespace = next();
    else if (arg === '--store-namespace') opts.storeNamespace = next();
    else if (arg === '--purge-orgs') opts.purgeOrgs = true;
    else if (arg === '--purge-invitations') opts.purgeInvitations = true;
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function loadFirestore() {
  try {
    return require('@google-cloud/firestore').Firestore;
  } catch (_) {
    console.error('Cannot find @google-cloud/firestore. Run `npm install` at the repo root first.');
    process.exit(1);
  }
}

function col(ns, name) {
  return ns ? `${ns}__${name}` : name;
}

class Plan {
  constructor() {
    this.entries = [];
    this.keys = new Set();
  }

  addDoc(path, reason) {
    this.push({ kind: 'doc', path }, path, reason);
  }

  addField(docPath, field, reason) {
    this.push({ kind: 'field', docPath, field }, `field:${docPath}.${field}`, reason);
  }

  push(entry, key, reason) {
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.entries.push({ ...entry, reason });
  }

  label(entry) {
    return entry.kind === 'field' ? `${entry.docPath} -> ${entry.field}` : entry.path;
  }

  async execute(db, apply) {
    if (!this.entries.length) {
      console.log('Nothing to delete — no server-side data found for this email.');
      return;
    }
    for (const entry of this.entries) {
      console.log(`${apply ? 'deleting' : '[dry-run] would delete'} ${this.label(entry)}  (${entry.reason})`);
    }
    if (!apply) return;
    let done = 0;
    for (const entry of this.entries) {
      await deleteEntry(db, entry);
      done += 1;
      if (done % 200 === 0) console.log(`… ${done}/${this.entries.length} deleted`);
    }
    console.log(`Deleted ${done} item(s).`);
  }
}

async function deleteEntry(db, entry) {
  if (entry.kind === 'field') {
    const { FieldValue } = require('@google-cloud/firestore');
    await db.doc(entry.docPath).update({ [entry.field]: FieldValue.delete() });
    return;
  }
  const segments = entry.path.split('/');
  if (segments.length % 2 === 0) {
    // Doc path: delete the doc and everything nested under it.
    await deleteRecursive(db.doc(entry.path));
  } else {
    for (const doc of await db.collection(entry.path).listDocuments()) {
      await deleteRecursive(doc);
    }
  }
}

async function deleteRecursive(docRef, depth = 0) {
  if (depth > 12) throw new Error(`Deletion nesting too deep under ${docRef.path}`);
  const collections = await docRef.listCollections();
  for (const c of collections) {
    const docs = await c.listDocuments();
    for (const d of docs) await deleteRecursive(d, depth + 1);
  }
  await docRef.delete().catch((err) => {
    if (err.code !== 5) throw err; // 5 = NOT_FOUND, already gone
  });
}

async function queryAll(ref) {
  const snap = await ref.limit(500).get();
  return snap.docs;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.emails.length) {
    console.log('Usage: node scripts/remove-user.js --email user@example.com [--uid <firebaseUid>] [--project <id>] [--database (default)] [--purge-orgs] [--purge-invitations] [--apply]');
    process.exit(opts.help ? 0 : 1);
  }
  const project = opts.project || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
  if (!project) {
    console.error('No GCP project. Pass --project <id> or set GOOGLE_CLOUD_PROJECT.');
    process.exit(1);
  }
  const Firestore = loadFirestore();
  const settings = { projectId: project };
  if (opts.database && opts.database !== '(default)') settings.databaseId = opts.database;
  const db = new Firestore(settings);

  const orgNs = opts.orgNamespace || 'org_service';
  const settingsNs = opts.settingsNamespace || 'settings_service';
  const storeRoot = opts.storeNamespace ? `aifleet__${opts.storeNamespace}` : 'aifleet';
  const plan = new Plan();
  let anyUserFound = false;

  for (const email of opts.emails) {
    console.log(`\n=== ${email} (project ${project}) ===`);
    for (const ns of [orgNs, settingsNs]) {
      const label = ns === orgNs ? 'org' : 'settings';
      // 1. Resolve the org/settings user doc(s): guard first, then a direct scan.
      let userIds = [];
      for (const variant of new Set([email, email.toLowerCase()])) {
        const guardPath = `${col(ns, 'unique_emails')}/${variant}`;
        const guard = await db.doc(guardPath).get();
        if (guard.exists) {
          if (guard.data()?.user_id) userIds.push(String(guard.data().user_id));
          plan.addDoc(guardPath, `${label} email guard`);
        }
      }
      const byScan = await queryAll(db.collection(col(ns, 'users')).where('email', '==', email));
      for (const d of byScan) if (d.get('email') === email) userIds.push(d.id);
      userIds = [...new Set(userIds)];
      if (userIds.length) anyUserFound = true;
      console.log(`${label}: user id(s) = ${userIds.join(', ') || '(none)'}`);

      // 2. Old Firebase uids: explicit --uid plus anything guarded for this user.
      const uids = new Set(opts.uids);
      for (const uid of userIds) {
        const subs = await queryAll(db.collection(col(ns, 'unique_external_subjects')).where('user_id', '==', uid));
        for (const d of subs) { uids.add(d.id); plan.addDoc(d.ref.path, `${label} external-subject guard (uid ${d.id})`); }
        const linked = await queryAll(db.collection(col(ns, 'unique_linked_identities')).where('user_id', '==', uid));
        for (const d of linked) {
          const subjectUid = String(d.id).split(':')[1];
          if (subjectUid) uids.add(subjectUid);
          plan.addDoc(d.ref.path, `${label} linked-identity guard`);
        }
      }
      opts.uids = [...uids];

      // 3. Users + everything nested under them.
      for (const uid of userIds) {
        plan.addDoc(`${col(ns, 'users')}/${uid}`, `${label} user doc (+ organizations index / personal projects subcollections)`);
      }
      if (ns === orgNs) {
        for (const userId of userIds) {
          const tokens = await queryAll(db.collection(col(ns, 'refresh_tokens')).where('user_id', '==', userId));
          for (const d of tokens) plan.addDoc(d.ref.path, 'refresh token');
          const lock = await db.doc(`${col(ns, 'user_org_locks')}/${userId}`).get();
          if (lock.exists) plan.addDoc(lock.ref.path, 'legacy user→org lock');
          // Memberships are keyed two ways: organizations/{org}/members/{user}
          // (authoritative, doc id = user) and organizations/{org}/memberships
          // /{membership id} (legacy, doc id = the membership). Both are listed
          // per org and filtered in memory, so no composite index is needed.
          const orgIds = new Set();
          const mirrored = await db.collection(`${col(ns, 'users')}/${userId}/organizations`).get();
          for (const d of mirrored.docs) orgIds.add(d.id);
          // Sweep for orgs whose per-user index mirror is missing or stale.
          try {
            const scan = await queryAll(db.collectionGroup('members').where('user_id', '==', userId));
            for (const d of scan) if (d.get('org_id')) orgIds.add(String(d.get('org_id')));
          } catch (err) {
            if (!err || err.code !== 9) throw err;
            console.log('note: members collection-group sweep skipped (no index); relying on users/{id}/organizations mirror.');
          }
          for (const orgId of orgIds) {
            for (const group of ['members', 'memberships']) {
              const docs = await db.collection(`${col(ns, 'organizations')}/${orgId}/${group}`).get();
              for (const d of docs.docs) {
                if (String(d.get('user_id')) !== userId && d.id !== userId) continue;
                plan.addDoc(d.ref.path, `${group} (org ${orgId}, role ${d.get('role')})`);
              }
            }
            if (opts.purgeOrgs) {
              // project_owner_index/{project_id} -> {owner_org_id} is a flat
              // top-level index that org deletion does not reach.
              const projects = await db.collection(`${col(ns, 'organizations')}/${orgId}/projects`).get();
              for (const d of projects.docs) {
                const indexed = await db.doc(`${col(ns, 'project_owner_index')}/${d.id}`).get();
                if (indexed.exists) plan.addDoc(indexed.ref.path, '--purge-orgs: project owner index');
              }
              plan.addDoc(`${col(ns, 'organizations')}/${orgId}`, '--purge-orgs: entire organization');
            }
          }
        }
        if (opts.purgeInvitations) {
          const hash = crypto.createHash('sha256').update(email).digest('hex');
          plan.addDoc(`${col(ns, 'email_invitation_index')}/${hash}`, '--purge-invitations: email invitation index');
        } else {
          const hash = crypto.createHash('sha256').update(email).digest('hex');
          const idx = await db.doc(`${col(ns, 'email_invitation_index')}/${hash}`).get();
          if (idx.exists) console.log(`note: ${col(ns, 'email_invitation_index')}/${hash} still holds pending invitations (kept; pass --purge-invitations to drop)`);
        }
      }
    }

    // 4. Gateway store: userProfiles is a uid-keyed map inside each `store`
    //    main document — the legacy root plus any per-org workspace roots.
    if (opts.uids.length) {
      const roots = new Set([storeRoot]);
      for (const c of await db.listCollections()) {
        if (c.id.startsWith('aifleet_workspace_')) roots.add(c.id);
      }
      for (const root of roots) {
        const snap = await db.doc(`${root}/store`).get();
        if (!snap.exists) continue;
        const profiles = snap.data()?.userProfiles || {};
        for (const uid of opts.uids) {
          if (Object.prototype.hasOwnProperty.call(profiles, uid)) {
            plan.addField(`${root}/store`, `userProfiles.${uid}`, 'gateway user profile (persona/displayName)');
          }
        }
      }
    }
  }

  if (!anyUserFound && !opts.uids.length) {
    console.log('\nNo org/settings user rows found for this email and no --uid given; nothing scheduled under the service namespaces.');
  }

  console.log(`\nFirestore database: ${opts.database || '(default)'} in ${project}`);
  console.log(`Plan: ${plan.entries.length} deletion(s). Mode: ${opts.apply ? 'APPLY' : 'dry-run'}`);
  await plan.execute(db, opts.apply);
  if (!opts.apply && plan.entries.length) {
    console.log('\nRe-run with --apply to delete. Then: sign out of the app and clear its site data (stale Firebase token), and confirm the account is gone from Firebase Auth before testing first login.');
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
