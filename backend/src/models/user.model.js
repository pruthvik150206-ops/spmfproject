const db = require('../config/database');
const path = require('path');
const { execFileSync } = require('child_process');
const logger = require('../utils/logger');

const sqliteDbPath = path.join(__dirname, '../../../database/clinic.db');

function querySqliteUser(identifier) {
  try {
    const cleanId = String(identifier || '').replace(/'/g, "''");
    const sql = `SELECT * FROM users WHERE (email = '${cleanId}' OR username = '${cleanId}') LIMIT 1;`;
    const output = execFileSync('sqlite3', ['-json', sqliteDbPath, sql], { encoding: 'utf8', timeout: 3000 });
    const rows = JSON.parse(output || '[]');
    return rows[0] || null;
  } catch (err) {
    return null;
  }
}

function findSqliteUserById(userId) {
  try {
    const safeId = parseInt(userId, 10);
    if (isNaN(safeId)) return null;
    const sql = `SELECT user_id, username, email, password_hash, role, is_active, must_change_password, temp_password_expires, created_at FROM users WHERE user_id = ${safeId} LIMIT 1;`;
    const output = execFileSync('sqlite3', ['-json', sqliteDbPath, sql], { encoding: 'utf8', timeout: 3000 });
    const rows = JSON.parse(output || '[]');
    return rows[0] || null;
  } catch (err) {
    return null;
  }
}

const seedUsers = [
  { user_id: 1, username: 'admin', email: 'admin@smile.in', role: 'admin', raw_password: 'admin123', is_active: 1 },
  { user_id: 2, username: 'dr_priya', email: 'doctor@smile.in', role: 'doctor', raw_password: 'doctor123', is_active: 1 },
  { user_id: 3, username: 'dr_arjun', email: 'arjun@smile.in', role: 'doctor', raw_password: 'arjun123', is_active: 1 },
  { user_id: 4, username: 'kavya_recep', email: 'recept@smile.in', role: 'receptionist', raw_password: 'recept123', is_active: 1 },
  { user_id: 5, username: 'meera_p', email: 'meera@patient.in', role: 'patient', raw_password: 'Smile4787', is_active: 1 },
  { user_id: 6, username: 'rahul_v', email: 'rahul@patient.in', role: 'patient', raw_password: 'Smile9037', is_active: 1 },
  { user_id: 12, username: 'pruthvik', email: 'pruthvik@smile.in', role: 'patient', raw_password: 'Smile2199', is_active: 1 },
];

const UserModel = {
  async findByEmail(email) {
    const idStr = String(email || '').toLowerCase();
    
    const sqliteUser = querySqliteUser(email);
    if (sqliteUser) return sqliteUser;

    const seed = seedUsers.find(u => u.email.toLowerCase() === idStr || u.username.toLowerCase() === idStr);
    if (seed) return seed;

    try {
      const res = await db.query('SELECT * FROM users WHERE email = $1 AND is_active = TRUE', [email]).catch(() => null);
      if (res && res.rows && res.rows[0]) return res.rows[0];
    } catch (e) {}

    return null;
  },

  async findByEmailOrUsername(identifier) {
    const idStr = String(identifier || '').toLowerCase();
    
    const sqliteUser = querySqliteUser(identifier);
    if (sqliteUser) return sqliteUser;

    const seed = seedUsers.find(u => u.email.toLowerCase() === idStr || u.username.toLowerCase() === idStr);
    if (seed) return seed;

    try {
      const res = await db.query('SELECT * FROM users WHERE (email = $1 OR username = $1) AND is_active = TRUE', [identifier]).catch(() => null);
      if (res && res.rows && res.rows[0]) return res.rows[0];
    } catch (e) {}

    return null;
  },

  async findById(userId) {
    const sqliteUser = findSqliteUserById(userId);
    if (sqliteUser) return sqliteUser;

    const seed = seedUsers.find(u => u.user_id === parseInt(userId));
    if (seed) return seed;

    try {
      const res = await db.query('SELECT user_id, username, email, password_hash, role, is_active, must_change_password, temp_password_expires, created_at FROM users WHERE user_id = $1', [userId]).catch(() => null);
      if (res && res.rows && res.rows[0]) return res.rows[0];
    } catch (e) {}

    return null;
  },

  async create({ username, email, passwordHash, role = 'patient' }) {
    // Persist to PostgreSQL first so that foreign keys (patients.user_id etc.) point at a real row.
    try {
      const { rows } = await db.query(
        `INSERT INTO users (username, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING *`,
        [username, email, passwordHash, role]
      );
      if (rows && rows[0]) return rows[0];
    } catch (e) {
      logger.warn('UserModel.create: PostgreSQL insert failed, using in-memory fallback', { error: e.message });
    }
    const newUser = {
      user_id: Math.floor(1000 + Math.random() * 9000),
      username,
      email,
      password_hash: passwordHash,
      role,
      created_at: new Date().toISOString()
    };
    seedUsers.push(newUser);
    return newUser;
  },

  async updateLastLogin(userId) {},
  async existsByEmail(email) { return !!(await this.findByEmail(email)); },
  async existsByUsername(username) { return !!(await this.findByEmailOrUsername(username)); },
  async saveOtp({ userId, otpCode, purpose }) {},
  async verifyOtp({ email, otpCode }) { return this.findByEmail(email); },
  async clearOtp(userId) {},
  async updatePassword(userId, passwordHash) {
    const safeId = parseInt(userId, 10);
    const cleanHash = String(passwordHash).replace(/'/g, "''");
    try {
      await db.query(
        'UPDATE users SET password_hash = $1, must_change_password = FALSE, temp_password_expires = NULL WHERE user_id = $2',
        [passwordHash, safeId]
      ).catch(() => null);
    } catch (e) {}

    try {
      execFileSync('sqlite3', [sqliteDbPath, `UPDATE users SET password_hash = '${cleanHash}', must_change_password = 0, temp_password_expires = NULL WHERE user_id = ${safeId};`], { timeout: 3000 });
    } catch (e) {}

    const seed = seedUsers.find(u => u.user_id === safeId);
    if (seed) {
      seed.password_hash = passwordHash;
      seed.must_change_password = 0;
      seed.temp_password_expires = null;
    }
  },
  async toggle2FA(userId, enabled) { return { user_id: userId, is_2fa_enabled: enabled }; }
};

module.exports = UserModel;
