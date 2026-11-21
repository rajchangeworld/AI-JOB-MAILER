import http from 'node:http';
import { env, envReport } from './config/env.js';
import { connectDB, disconnectDB } from './config/db.js';
import { createApp } from './app.js';
import { startDraftWorker } from './services/draftWorker.js';
import { startFindWorker } from './services/findWorker.js';
import { startSendWorker } from './services/sendWorker.js';
import { startReplyWorker, stopReplyWorker } from './services/replyWorker.js';
import { startRetryWorker, stopRetryWorker } from './services/retryWorker.js';
import { migrateJobs, migrateMail } from './models/migrate.js';
import { maskEmail } from './utils/mailer.js';

async function main() {
  try {
    await connectDB(env.MONGO_URI);
  } catch (err) {
    console.error(
      `\n✖ Could not connect to MongoDB at ${env.MONGO_URI}\n  ${err.message}\n` +
        '  Is MongoDB running? macOS: brew services start mongodb-community\n'
    );
    process.exit(1);
  }

  try {
    const m = await migrateJobs(); // "Send again" index; archive removed → no row stays hidden
    if (m.droppedOldIndex) console.log(`  Companies: one-row-per-company index updated for "Send again" (${m.flagged} rows)`);
    if (m.unarchived) console.log(`  Companies: archive was removed — ${m.unarchived} archived row(s) are back in the list`);
  } catch (err) {
    console.error(`✖ Could not update the companies index: ${err.message} — "Send again" may fail until it is fixed`);
  }
  try {
    await migrateMail(); // per-user Gmail: IMAP cursor index, Reply-To option removed
  } catch (err) {
    console.error(`✖ Could not update the replies index: ${err.message}`);
  }

  try {
    const { recovered, requeued } = await startDraftWorker();
    if (recovered || requeued) console.log(`  Draft queue: ${requeued} rows queued again (${recovered} were stuck in drafting)`);
  } catch (err) {
    console.error(`✖ Draft worker could not start: ${err.message}`); // the API still works
  }
  try {
    const { recovered, requeued } = await startFindWorker();
    if (recovered || requeued) console.log(`  Find queue: ${requeued} rows queued again (${recovered} were stuck in finding)`);
  } catch (err) {
    console.error(`✖ Email finder could not start: ${err.message}`);
  }
  let sendState = { recovered: 0, smtp: { ok: false, reason: 'not started' } };
  try {
    sendState = await startSendWorker(); // also: transporter.verify()
    if (sendState.recovered) {
      console.log(`  ⚠ ${sendState.recovered} email(s) were mid-send when the server stopped → marked failed (check Gmail's Sent folder; never re-sent automatically)`);
    }
  } catch (err) {
    console.error(`✖ Send worker could not start: ${err.message}`);
  }

  let retryWaiting = 0;
  try {
    retryWaiting = await startRetryWorker(); // 30s draft / email-finder retries (never sends)
  } catch (err) {
    console.error(`✖ Retry worker could not start: ${err.message}`);
  }

  // Replies: each user's own Gmail (Profile) + the SMTP_USER inbox. A wrong SMTP_USER App Password would fail IMAP
  // too → that inbox isn't polled. First check ~30s after startup, then every REPLY_POLL_MINUTES.
  const replyState = startReplyWorker({ skipEnv: sendState.smtp.reason === 'auth' });

  const server = http.createServer(createApp());

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      const airplay =
        process.platform === 'darwin' && env.PORT === 5000
          ? '\n  On macOS, AirPlay Receiver uses port 5000: set PORT=5001 in .env (or turn AirPlay Receiver off).'
          : '';
      console.error(`\n✖ Port ${env.PORT} is already in use.${airplay}\n`);
    } else {
      console.error('✖ Server error:', err);
    }
    process.exit(1);
  });

  server.listen(env.PORT, () => {
    console.log(`✓ API ready → http://localhost:${env.PORT}/api  (${env.NODE_ENV})`);
    console.log(`  CORS origins: ${env.FRONTEND_URLS.join(', ')}`);
    console.log(`  Reset emails: ${env.MAIL_ENABLED ? `SMTP via ${env.SMTP.host}` : 'printed here (no SMTP configured)'}`);
    // which secrets were found — status only, never a value or any part of one
    console.log(`  Env file: ${envReport.file}${envReport.found ? '' : '  ✖ NOT FOUND'}`);
    for (const k of envReport.keys) {
      const where = k.source === 'shell' ? ' (from your shell environment, not the file)' : '';
      const dup = k.count > 1 ? `  ⚠ appears ${k.count} times in .env — using the last non-empty one` : '';
      console.log(`    ${k.key.padEnd(15)} ${k.status}${where}${dup}`);
    }
    console.log(
      env.AI_ENABLED
        ? `  AI drafts: on (model ${env.GROQ_MODEL}, ${env.DRAFT_CONCURRENCY} at a time)`
        : '  AI drafts: OFF — set GROQ_API_KEY in backend/.env',
    );
    const s = sendState.smtp;
    const modeNote = env.SEND_MODE_RAW && !['test', 'live'].includes(env.SEND_MODE_RAW) ? ' (SEND_MODE is not "test"/"live" → TEST)' : '';
    console.log(
      `  Sending: ${env.SEND_MODE === 'live' ? 'LIVE — emails go to the companies' : `TEST → ${maskEmail(env.SEND_TEST_TO)}`}${modeNote}` +
        `${env.SMTP_FAKE ? ' [FAKE transport: nothing leaves this machine]' : ''} · each user sends from the Gmail connected in Profile`,
    );
    console.log(
      env.SMTP_ENC_KEY_STATUS === 'set'
        ? '  SMTP_ENC_KEY: set — Gmail App Passwords in Profile are stored encrypted (AES-256-GCM)'
        : `  ⚠ SMTP_ENC_KEY ${env.SMTP_ENC_KEY_STATUS} — "Connect" in Profile is off. Run: npm run gen-key --prefix backend`,
    );
    console.log(
      env.GOOGLE_ENABLED
        ? `  Google: on — "Continue with Google" + "Connect with Google" (redirect: ${env.GOOGLE_REDIRECT_URI})`
        : '  Google: OFF — buttons disabled. Run: npm run setup-google --prefix backend',
    );
    console.log(
      env.SMTP_FALLBACK_USERS.length
        ? `  SMTP_USER fallback allowed for ${env.SMTP_FALLBACK_USERS.length} app account(s) (SMTP_FALLBACK_USERS); everyone else connects their own Gmail`
        : '  ⚠ SMTP_FALLBACK_USERS empty — nobody sends from SMTP_USER; users must connect their own Gmail (npm run setup-google --prefix backend sets it)',
    );
    console.log(
      s.ok
        ? `  Fallback account: SMTP_USER ${maskEmail(env.SMTP.user)}`
        : s.reason === 'no_test_to'
          ? '  Gmail sending: OFF — TEST mode needs SEND_TEST_TO in backend/.env'
          : s.reason === 'throttled'
            ? `  Fallback SMTP_USER: OFF for now — Gmail says too many login attempts (${s.detail}); retrying every minute`
            : `  Fallback SMTP_USER: OFF — SMTP_USER/SMTP_PASS missing or wrong${s.detail ? ` (Gmail: ${s.detail})` : ''} (users with their own Gmail still send)`,
    );
    if (env.SEND_GAP_SECONDS_OVERRIDE) console.log(`  ⚠ SEND_GAP_SECONDS_OVERRIDE: ${env.SEND_GAP_SECONDS_OVERRIDE}s between emails (test mode only)`);
    if (env.SEND_GAP_OVERRIDE_IGNORED) console.log('  ⚠ SEND_GAP_SECONDS_OVERRIDE is ignored in LIVE mode');
    console.log(
      `  Replies: on (every ${env.REPLY_POLL_MINUTES} min, read-only: each user's own Gmail${replyState.envInbox ? ' + the SMTP_USER inbox' : ''}` +
        `${env.IMAP_FAKE ? ' — FAKE empty mailbox' : ''})`,
    );
    console.log(`  Auto-retry: failed drafts / emails not found are tried again every 30s${retryWaiting ? ` (${retryWaiting} waiting)` : ''}`);
    console.log(
      env.FINDER_ENABLED
        ? `  Email finder: on (max ${env.FIND_MAX_CREDITS} Tavily credits/search, budget ${env.TAVILY_MONTHLY_CREDITS}/month)`
        : `  Email finder: OFF — set TAVILY_API_KEY${env.AI_ENABLED ? '' : ' and GROQ_API_KEY'} in backend/.env`,
    );
  });

  const shutdown = (signal) => {
    console.log(`\n${signal} received — shutting down`);
    stopReplyWorker();
    stopRetryWorker();
    server.close(() => {
      disconnectDB().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
