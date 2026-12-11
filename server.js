const express = require('express');
const cors = require('cors');
const path = require('path');
require('dotenv').config();
const { Pool } = require('pg');
const app = express();
const PORT = process.env.PORT || 3000;
app.use(cors());
app.use(express.json({ limit: '8mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Conexión a PostgreSQL externo (ej. Supabase o Neon) vía DATABASE_URL
const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  console.error('Falta la variable de entorno DATABASE_URL con la cadena de conexión a PostgreSQL.');
  process.exit(1);
}
const pool = new Pool({
  connectionString,
  ssl: {
    rejectUnauthorized: false
  },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL error:', err);
});

// INICIAR BASE

async function initDatabase() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS equipos (
        id SERIAL PRIMARY KEY,
        nombre TEXT NOT NULL UNIQUE,
        activo BOOLEAN NOT NULL DEFAULT TRUE
      );

      CREATE TABLE IF NOT EXISTS novedades (
        id TEXT PRIMARY KEY,
        equipo_id INTEGER NOT NULL REFERENCES equipos(id),
        tecnico TEXT NOT NULL,
        tipo TEXT NOT NULL,
        prioridad TEXT NOT NULL,
        descripcion TEXT NOT NULL,
        horas TEXT DEFAULT '',
        foto_base64 TEXT,
        ot_id TEXT DEFAULT '',
        fecha_texto TEXT NOT NULL,
        creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS ordenes_trabajo (
        id TEXT PRIMARY KEY,
        equipo_id INTEGER NOT NULL REFERENCES equipos(id),
        novedad_id TEXT REFERENCES novedades(id),
        descripcion TEXT NOT NULL,
        asignado TEXT NOT NULL,
        estado TEXT NOT NULL DEFAULT 'Abierta',
        fecha_prog TEXT NOT NULL,
        creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS estados_equipos (
        equipo_id INTEGER PRIMARY KEY REFERENCES equipos(id) ON DELETE CASCADE,
        estado TEXT NOT NULL DEFAULT 'SIN_INFO',
        fecha_desde TEXT DEFAULT '',
        fecha_hasta TEXT DEFAULT '',
        motivo TEXT DEFAULT '',
        cambiado_por TEXT DEFAULT '',
        actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE novedades
      ADD COLUMN IF NOT EXISTS foto_base64 TEXT;
    `);

    const { rows: countRows } = await client.query('SELECT COUNT(*)::int AS total FROM equipos');
    if (countRows[0].total === 0) {
      const EQUIPOS_INICIALES = [
        "Planchadora","Guillotina","Plasma (PLA)","Plasma (PAC)","Plegadora grande","Plegadora chica",
        "Pateadores 1 a 7","Pateadores 8 a 14","Pateadores 15 a 21",
        "Central hid. pateadores 1-7","Central hid. pateadores 8-14","Central hid. pateadores 15-21",
        "Pórtico 1 OSW","Pórtico 2 CPE","Pórtico 3 SPE","Pórtico Área 30",
        "Puente 1","Puente 2","Puente 3","Puente 4","Puente 5","Puente 6","Puente 7",
        "Puente 8","Puente 9","Puente 10","Puente 11","Puente 12","Puente 13",
        "Cabrestante Área 40","Cabrestante Móvil","Cabrestante Sur","Cabrestante Sur 30","Cabrestante Norte 30",
        "Boguie","Aguilera","Cama de rolos traslado de chapas","Granalladora","Horno de pintura",
        "Aspiración granalladora","Aspiración pintura","Retro pala","Autoelevador A16 - 16T",
        "Grúa China 70T","Bobcat B1","Bobcat B2","Toyota","Fuentes de soldar","Cabezales",
        "Extractores","Tableros","Tableros móviles","Sala de bombas","Compresor 1 GA90","Compresor 2 GA90",
        "Sala eléctrica", "Grua Torre", "Generador", "Motobomba"
      ];

      await client.query('BEGIN');
      for (const nombre of EQUIPOS_INICIALES) {
        await client.query(
          'INSERT INTO equipos (nombre) VALUES ($1) ON CONFLICT (nombre) DO NOTHING',
          [nombre]
        );
      }

      const { rows: eqs } = await client.query('SELECT id, nombre FROM equipos');
      const eqMap = new Map(eqs.map(e => [e.nombre, e.id]));

      const otIniciales = [
        ['OT-001', eqMap.get('Compresor 2 GA90'), 'Revamping Elektronikon - pantalla nueva', 'Fernando (Elec)', 'Cerrada', '02/12/2026'],
        ['OT-002', eqMap.get('Compresor 1 GA90'), 'Revamping Elektronikon - programado Enero 2027', 'Fernando (Elec) / Matías (Elec)', 'Abierta', 'Programada Ene 2027'],
        ['OT-003', eqMap.get('Compresor 1 GA90'), 'Service 24.000 hs marcha - faltan 1.706 hs - filtros / aceite', 'Mauro (Mec) / David (Mec)', 'Programada por horas', 'A 24.000 hs']
      ];

      for (const ot of otIniciales) {
        if (ot[1]) {
          await client.query(`
            INSERT INTO ordenes_trabajo (id, equipo_id, descripcion, asignado, estado, fecha_prog)
            VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (id) DO NOTHING
          `, ot);
        }
      }
      await client.query('COMMIT');
    }

    // Asegurar que todo equipo activo tenga fila en estados_equipos
    await client.query(`
      INSERT INTO estados_equipos (equipo_id, estado, motivo)
      SELECT id, 'SIN_INFO', 'Todavía nadie cargó el estado'
      FROM equipos
      WHERE activo = TRUE
      ON CONFLICT (equipo_id) DO NOTHING
    `);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// GET /api/estado -> Devuelve equipos, novedades, OT y estados de equipos
app.get('/api/estado', async (req, res) => {
  try {
    const eqRes = await pool.query('SELECT nombre FROM equipos WHERE activo = TRUE ORDER BY id ASC');
    const equipos = eqRes.rows.map(r => r.nombre);

    const novRes = await pool.query(`
      SELECT n.id, n.fecha_texto AS fec, n.tecnico AS tec, e.nombre AS eq,
             n.tipo, n.prioridad AS prio, n.descripcion AS txt,
             COALESCE(n.horas, '') AS horas, COALESCE(n.ot_id, '') AS ot,
             n.foto_base64 AS foto
      FROM novedades n
      JOIN equipos e ON e.id = n.equipo_id
      ORDER BY n.creado_en DESC
    `);

    const otRes = await pool.query(`
      SELECT o.id, e.nombre AS eq, o.descripcion AS txt, o.asignado AS tec,
             o.estado AS est, o.fecha_prog AS fec, COALESCE(o.novedad_id, '') AS origen
      FROM ordenes_trabajo o
      JOIN equipos e ON e.id = o.equipo_id
      ORDER BY o.creado_en DESC
    `);

    const estRes = await pool.query(`
      SELECT e.nombre AS eq,
             COALESCE(ee.estado, 'SIN_INFO') AS e,
             COALESCE(ee.fecha_desde, '') AS d,
             COALESCE(ee.fecha_hasta, '') AS h,
             COALESCE(ee.motivo, '') AS m,
             COALESCE(ee.cambiado_por, '') AS quien,
             TO_CHAR(ee.actualizado_en AT TIME ZONE 'America/Argentina/Buenos_Aires', 'DD/MM/YYYY HH24:MI:SS') AS cuando
      FROM equipos e
      LEFT JOIN estados_equipos ee ON ee.equipo_id = e.id
      WHERE e.activo = TRUE
      ORDER BY e.id ASC
    `);

    const estados = {};
    for (const row of estRes.rows) {
      estados[row.eq] = {
        e: row.e,
        d: row.d,
        h: row.h,
        m: row.m,
        quien: row.quien,
        cuando: row.cuando
      };
    }

    res.json({ ok: true, equipos, nov: novRes.rows, ots: otRes.rows, estados });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/estados -> Actualiza el estado de un equipo en estados_equipos
app.post('/api/estados', async (req, res) => {
  try {
    const { eq, estado, desde, hasta, motivo, quien, cuando } = req.body;
    const estadosValidos = ['SIN_INFO', 'DISPONIBLE', 'PRODUCCION', 'FALLA', 'MANTENIMIENTO'];

    if (!eq || !estadosValidos.includes(estado)) {
      return res.status(400).json({ ok: false, error: 'Equipo o estado inválido' });
    }

    const eqRes = await pool.query('SELECT id FROM equipos WHERE nombre = $1 AND activo = TRUE', [eq]);
    if (eqRes.rows.length === 0) {
      return res.status(404).json({ ok: false, error: 'Equipo no encontrado' });
    }

    const equipoId = eqRes.rows[0].id;

    await pool.query(`
      INSERT INTO estados_equipos (equipo_id, estado, fecha_desde, fecha_hasta, motivo, cambiado_por, actualizado_en)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
      ON CONFLICT (equipo_id) DO UPDATE SET
        estado = EXCLUDED.estado,
        fecha_desde = EXCLUDED.fecha_desde,
        fecha_hasta = EXCLUDED.fecha_hasta,
        motivo = EXCLUDED.motivo,
        cambiado_por = EXCLUDED.cambiado_por,
        actualizado_en = NOW()
    `, [equipoId, estado, desde || '', hasta || '', motivo || '', quien || '']);

    res.json({
      ok: true,
      estado: {
        e: estado,
        d: desde || '',
        h: hasta || '',
        m: motivo || '',
        quien: quien || '',
        cuando: cuando || new Date().toLocaleString('es-AR')
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/novedades -> Guarda nueva novedad
app.post('/api/novedades', async (req, res) => {
  try {
    const { id, fec, tec, eq, tipo, prio, txt, horas, foto } = req.body;
    if (!txt || !eq) {
      return res.status(400).json({ ok: false, error: 'Equipo y descripción son obligatorios' });
    }

    const eqRes = await pool.query('SELECT id FROM equipos WHERE nombre = $1', [eq]);
    if (eqRes.rows.length === 0) {
      return res.status(404).json({ ok: false, error: 'Equipo no encontrado' });
    }

    if (foto && (typeof foto !== 'string' ||
        !/^data:image\/(jpeg|png|webp);base64,/.test(foto) ||
        foto.length > 6 * 1024 * 1024)) {
      return res.status(400).json({
        ok: false,
        error: 'La foto no es válida o supera el tamaño permitido. Probá con una imagen más pequeña.'
      });
    }

    const novId = id || ('N-' + Date.now().toString().slice(-6));
    const fecha = fec || new Date().toLocaleString('es-AR');

    await pool.query(`
      INSERT INTO novedades
        (id, equipo_id, tecnico, tipo, prioridad, descripcion, horas, foto_base64, fecha_texto)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `, [novId, eqRes.rows[0].id, tec, tipo, prio, txt, horas || '', foto || null, fecha]);

    res.json({ ok: true, id: novId });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/ot -> Convierte una novedad en OT con numeración sin duplicados
app.post('/api/ot', async (req, res) => {
  const client = await pool.connect();
  try {
    const { novId, tec } = req.body;
    await client.query('BEGIN');

    const novRes = await client.query(`
      SELECT n.*, e.nombre AS eq_nombre
      FROM novedades n
      JOIN equipos e ON e.id = n.equipo_id
      WHERE n.id = $1
      FOR UPDATE
    `, [novId]);

    if (novRes.rows.length === 0) {
      throw new Error('Novedad no encontrada');
    }

    const nov = novRes.rows[0];
    if (nov.ot_id) {
      await client.query('COMMIT');
      return res.json({ ok: true, id: nov.ot_id, alreadyExisted: true });
    }

    const allOtsRes = await client.query('SELECT id FROM ordenes_trabajo');
    let maxNum = 0;
    for (const r of allOtsRes.rows) {
      const m = String(r.id).match(/OT-(\d+)/i);
      if (m && parseInt(m[1], 10) > maxNum) maxNum = parseInt(m[1], 10);
    }
    const nextId = 'OT-' + String(maxNum + 1).padStart(3, '0');

    const asignado = tec || (
      nov.tecnico.includes('Mec') ? 'Mauro (Mec) / David (Mec)' :
      nov.tecnico.includes('Elec') ? 'Fernando (Elec) / Matías (Elec) / Germán (Elec)' :
      'Facundo (Analista)'
    );

    await client.query(`
      INSERT INTO ordenes_trabajo (id, equipo_id, novedad_id, descripcion, asignado, estado, fecha_prog)
      VALUES ($1, $2, $3, $4, $5, 'Abierta', $6)
    `, [nextId, nov.equipo_id, nov.id, nov.descripcion, asignado, nov.fecha_texto]);

    await client.query('UPDATE novedades SET ot_id = $1 WHERE id = $2', [nextId, nov.id]);

    await client.query('COMMIT');
    res.json({ ok: true, id: nextId, alreadyExisted: false });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(400).json({ ok: false, error: err.message });
  } finally {
    client.release();
  }
});

// PATCH /api/ot/:id/estado -> Cerrar / Reabrir OT
app.patch('/api/ot/:id/estado', async (req, res) => {
  try {
    const { id } = req.params;
    const { estado, usuario } = req.body;

    const autorizados = ['Pablo', 'Facundo (Analista)', 'Omar - Jefe Mantenimiento'];
    if (!autorizados.includes(usuario)) {
      return res.status(403).json({ ok: false, error: 'Usuario sin permiso para cerrar/reabrir OT' });
    }

    const upd = await pool.query(
      'UPDATE ordenes_trabajo SET estado = $1 WHERE id = $2',
      [estado, id]
    );

    if (upd.rowCount === 0) {
      return res.status(404).json({ ok: false, error: 'OT no encontrada' });
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

async function testConnection() {
  try {
    const result = await pool.query(`
      SELECT NOW() AS server_time,
             current_database() AS database
    `);

    console.log('SUPABASE CONNECTED!');
    console.log(result.rows[0]);
  } catch (error) {
    console.error('SUPABASE CONNECTION FAILED:');
    console.error(error);
  }
}

testConnection();

initDatabase()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`Servidor conectado a PostgreSQL en http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Error inicializando PostgreSQL:', err);
    process.exit(1);
  });