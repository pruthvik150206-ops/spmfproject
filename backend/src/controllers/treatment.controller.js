const db = require('../config/database');
const { success, created, notFound, badRequest } = require('../utils/response');
const path = require('path');
const { execFileSync } = require('child_process');

const sqliteDbPath = path.join(__dirname, '../../../database/clinic.db');

function querySqlite(sql) {
  try {
    const output = execFileSync('sqlite3', ['-json', sqliteDbPath, sql], { encoding: 'utf8', timeout: 1500 });
    return JSON.parse(output || '[]');
  } catch (err) {
    return [];
  }
}

const TreatmentController = {
  async list(req, res) {
    try {
      const { category } = req.query;
      const where = category ? 'WHERE category=$1 AND is_active=TRUE' : 'WHERE is_active=TRUE';
      const params = category ? [category] : [];
      const { rows } = await db.query(`SELECT * FROM treatments ${where} ORDER BY category,treatment_name`, params);
      return success(res, rows);
    } catch (err) {
      const sqlWhere = req.query.category ? `WHERE category='${req.query.category}' AND is_active=1` : 'WHERE is_active=1';
      const sqliteRows = querySqlite(`SELECT * FROM treatments ${sqlWhere} ORDER BY category, treatment_name;`);
      return success(res, sqliteRows);
    }
  },
  async getOne(req, res) {
    try {
      const { rows } = await db.query('SELECT * FROM treatments WHERE treatment_id=$1', [req.params.id]);
      if (!rows[0]) return notFound(res, 'Treatment');
      return success(res, rows[0]);
    } catch (err) {
      const sqliteRows = querySqlite(`SELECT * FROM treatments WHERE treatment_id=${parseInt(req.params.id, 10)};`);
      if (!sqliteRows[0]) return notFound(res, 'Treatment');
      return success(res, sqliteRows[0]);
    }
  },
  async create(req, res) {
    const { treatment_name, category, base_cost, description, duration_mins = 30 } = req.body;
    if (!treatment_name || !category || base_cost == null) return badRequest(res, 'treatment_name, category and base_cost are required');
    try {
      const { rows } = await db.query(
        `INSERT INTO treatments (treatment_name,category,description,base_cost,duration_mins) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [treatment_name, category, description, base_cost, duration_mins]
      );
      return created(res, rows[0]);
    } catch (err) {
      return res.status(500).json({ success: false, error: { message: err.message } });
    }
  },
  async update(req, res) {
    const fields = ['treatment_name','category','description','base_cost','duration_mins','is_active'];
    const updates = [], values = [];
    let idx = 1;
    for (const f of fields) {
      if (req.body[f] !== undefined) { updates.push(`${f}=$${idx++}`); values.push(req.body[f]); }
    }
    if (!updates.length) return badRequest(res, 'No fields to update');
    values.push(req.params.id);
    try {
      const { rows } = await db.query(`UPDATE treatments SET ${updates.join(',')} WHERE treatment_id=$${idx} RETURNING *`, values);
      if (!rows[0]) return notFound(res, 'Treatment');
      return success(res, rows[0]);
    } catch (err) {
      return res.status(500).json({ success: false, error: { message: err.message } });
    }
  },
};

module.exports = TreatmentController;
