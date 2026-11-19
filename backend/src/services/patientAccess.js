const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../config/database');
const logger = require('../utils/logger');
const path = require('path');
const { execFileSync } = require('child_process');

const sqliteDbPath = path.join(__dirname, '../../../database/clinic.db');

const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'; // no ambiguous 0/O/1/l
const tempPassword = (n = 12) =>
  Array.from({ length: n }, () => CHARS[crypto.randomInt(CHARS.length)]).join('');

function querySqlite(sql) {
  try {
    const output = execFileSync('sqlite3', ['-json', sqliteDbPath, sql], { encoding: 'utf8', timeout: 3000 });
    return JSON.parse(output || '[]');
  } catch (err) {
    return [];
  }
}

function runSqlite(sql) {
  try {
    execFileSync('sqlite3', [sqliteDbPath, sql], { encoding: 'utf8', timeout: 3000 });
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * Invite a patient to the portal on first appointment confirmation.
 * Generates a temporary 12-char password, stores its bcrypt hash,
 * sets must_change_password=true and temp_password_expires in 7 days,
 * and sends an email via Resend API (or logs in test mode).
 */
async function inviteToPortal(patientId, { force = false } = {}) {
  const safeId = parseInt(patientId, 10);
  if (isNaN(safeId)) return { sent: false, reason: 'invalid-id' };

  let p = null;
  try {
    const res = await db.query(
      `SELECT p.patient_id, p.first_name, p.last_name, p.user_id, p.portal_invited_at, u.email
         FROM patients p JOIN users u ON u.user_id = p.user_id
        WHERE p.patient_id = $1`, [safeId]
    ).catch(() => null);
    if (res && res.rows && res.rows[0]) p = res.rows[0];
  } catch (e) {}

  if (!p) {
    const rows = querySqlite(
      `SELECT p.patient_id, p.first_name, p.last_name, p.user_id, p.portal_invited_at, u.email
         FROM patients p JOIN users u ON u.user_id = p.user_id
        WHERE p.patient_id = ${safeId} LIMIT 1;`
    );
    if (rows && rows[0]) p = rows[0];
  }

  if (!p) return { sent: false, reason: 'patient-not-found' };

  const email = (p.email || '').trim().toLowerCase();
  const isFakeEmail = !email || email.endsWith('@website.local') || (email.includes('@smileclinic.in') && email.startsWith('patient_'));
  if (isFakeEmail) {
    logger.info('Skipping portal invite: patient has no valid email', { patientId: safeId });
    return { sent: false, reason: 'no-email' };
  }

  if (p.portal_invited_at && !force) {
    logger.info('Skipping portal invite: already invited', { patientId: safeId, invitedAt: p.portal_invited_at });
    return { sent: false, reason: 'already-invited' };
  }

  const pw = tempPassword(12);
  const hash = await bcrypt.hash(pw, 12);
  const expiresDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const expiresIso = expiresDate.toISOString();

  // Update in PostgreSQL (if online)
  try {
    await db.query(
      `UPDATE users
          SET password_hash = $1,
              must_change_password = TRUE,
              temp_password_expires = NOW() + INTERVAL '7 days'
        WHERE user_id = $2`, [hash, p.user_id]
    ).catch(() => null);
    await db.query(`UPDATE patients SET portal_invited_at = NOW() WHERE patient_id = $1`, [safeId]).catch(() => null);
  } catch (e) {}

  // Update in SQLite
  const cleanHash = hash.replace(/'/g, "''");
  runSqlite(`UPDATE users SET password_hash = '${cleanHash}', must_change_password = 1, temp_password_expires = '${expiresIso}' WHERE user_id = ${parseInt(p.user_id, 10)};`);
  runSqlite(`UPDATE patients SET portal_invited_at = '${new Date().toISOString()}' WHERE patient_id = ${safeId};`);

  const portalUrl = process.env.PORTAL_URL || 'http://localhost:5000/portal';
  const emailSubject = 'Your Trident Clinic Patient Portal Login';
  const emailText =
`Hello ${p.first_name || 'Patient'},

Your appointment is confirmed. You can now view your visits, prescriptions, and records online.

Portal:   ${portalUrl}
Login:    ${email}
Password: ${pw}   (temporary, valid for 7 days)

For your security, you will be prompted to set your permanent password on your first sign-in.

Trident Dental & ENT Clinic`;

  const emailHtml = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 520px; margin: 0 auto; padding: 28px; border: 1px solid #CDECEE; border-radius: 12px; background: #FFFFFF; color: #0A2528;">
      <div style="font-size: 20px; font-weight: 700; color: #054D51; margin-bottom: 6px;">Trident Dental &amp; ENT Clinic</div>
      <div style="font-size: 13px; color: #528589; margin-bottom: 22px;">Patient Portal Invitation</div>

      <p style="font-size: 14px; line-height: 1.6; margin-bottom: 16px;">
        Hello <strong>${p.first_name || 'Patient'}</strong>,
      </p>
      <p style="font-size: 14px; line-height: 1.6; color: #24585C; margin-bottom: 20px;">
        Your appointment has been confirmed. You can now access your treatment summaries, prescriptions, and upcoming appointments online.
      </p>

      <div style="background: #F5FBFC; border: 1px solid #CDECEE; border-radius: 8px; padding: 18px; margin-bottom: 22px;">
        <div style="font-size: 12px; font-weight: 600; text-transform: uppercase; color: #087E84; letter-spacing: 0.08em; margin-bottom: 10px;">Your Portal Login Credentials</div>
        <div style="font-size: 13px; margin-bottom: 6px;"><strong>Login Email:</strong> <span style="font-family: monospace; color: #054D51;">${email}</span></div>
        <div style="font-size: 13px; margin-bottom: 8px;"><strong>Temporary Password:</strong> <span style="font-family: monospace; font-size: 15px; background: #EAF6F7; padding: 2px 8px; border-radius: 4px; font-weight: 700; color: #087E84;">${pw}</span></div>
        <div style="font-size: 11px; color: #528589;">Temporary password expires in 7 days. You will be prompted to choose your permanent password on first sign-in.</div>
      </div>

      <div style="text-align: center; margin-bottom: 22px;">
        <a href="${portalUrl}" style="display: inline-block; padding: 12px 28px; background: #06AFB6; color: #FFFFFF; font-weight: 600; font-size: 14px; text-decoration: none; border-radius: 6px;">Access Patient Portal &rarr;</a>
      </div>

      <div style="font-size: 11px; color: #528589; line-height: 1.5; border-top: 1px solid #EAF6F7; padding-top: 14px;">
        If you have questions, please contact Trident Clinic reception at +91 98451 89814.
      </div>
    </div>
  `;

  const resendApiKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.EMAIL_FROM || 'onboarding@resend.dev';

  if (resendApiKey) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${resendApiKey.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [email],
          subject: emailSubject,
          html: emailHtml,
          text: emailText,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        logger.info('Portal invitation sent via Resend API', { patientId: safeId, email, resendId: data.id });
        return { sent: true, provider: 'resend', resendId: data.id, tempPassword: pw };
      } else {
        logger.warn('Resend API returned warning', { error: data });
      }
    } catch (err) {
      logger.error('Failed to send invite via Resend', { error: err.message });
    }
  }

  logger.info('Portal invitation generated (local trial mode)', {
    patientId: safeId,
    email,
    tempPassword: pw,
  });

  return { sent: true, provider: 'local_trial', tempPassword: pw };
}

module.exports = { inviteToPortal, tempPassword };

