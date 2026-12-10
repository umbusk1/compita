import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { PLAN_TITANIUM, planConVencimiento, normalizarPlan, maxFamiliasPlan } from './_planes.js';

// Dirección pública del sitio para los enlaces de los correos (nov 2026).
// Para mudarse a compita.do basta con cambiar este valor o definir SITE_URL en Vercel.
const SITE_URL = process.env.SITE_URL || 'https://compita.do';


const { Pool } = pg;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const JWT_SECRET = process.env.JWT_SECRET || 'compita-admin-secret-2026';

// Verificar token
function verificarToken(authHeader) {
  try {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return null;
    }
    const token = authHeader.substring(7);
    const decoded = jwt.verify(token, JWT_SECRET);
    // Nov 2026: las sesiones de usuarios normales (y los enlaces de correo) se firman con
    // la misma clave. Sin esta comprobación, cualquier usuario con sesión iniciada pasaba
    // por administrador. Una sesión de administrador tiene id y rol, y no tiene empresaId
    // ni tipo (es la misma regla que usa api/empresas.js).
    if (!decoded || !decoded.id || decoded.empresaId || decoded.userId || decoded.tipo
        || !['admin', 'superadmin'].includes(decoded.rol)) {
      return null;
    }
    return decoded;
  } catch (error) {
    return null;
  }
}

// Handler principal
export default async function handler(req, res) {
  const { action } = req.query;

  try {
    switch(action) {
      case 'login':
        return await handleLogin(req, res);
      case 'stats':
        return await handleStats(req, res);
      case 'verify':
        return await handleVerify(req, res);
      case 'detalle':
        return await handleDetalle(req, res);
      case 'actualizar':
        return await handleActualizar(req, res);
      case 'resetear_cuota':
        return await handleResetearCuota(req, res);
      case 'crear_empresa':
        return await handleCrearEmpresa(req, res);
      case 'desactivar_empresa':
        return await handleDesactivarEmpresa(req, res);
      case 'reactivar_empresa':
        return await handleReactivarEmpresa(req, res);
      case 'eliminar_empresa':
        return await handleEliminarEmpresa(req, res);
      case 'ejecutar_scraping':
        return await handleEjecutarScraping(req, res);
      case 'ejecutar_analisis':
        return await handleEjecutarAnalisis(req, res);
      case 'invitar_admin':
        return await handleInvitarAdmin(req, res);
      // ── NUEVO: Contingencia ──────────────────────────────────────────────
      case 'estado_sistema':
        return await handleEstadoSistema(req, res);
      case 'abortar_contingencia':
        return await handleAbortarContingencia(req, res);
      case 'restaurar_sistema':
        return await handleRestaurarSistema(req, res);
      // ────────────────────────────────────────────────────────────────────
      default:
        return res.status(400).json({ error: 'Acción no especificada' });
    }
  } catch (error) {
    console.error('Error en admin API:', error);
    return res.status(500).json({ error: 'Error interno del servidor' });
  }
}

// LOGIN
async function handleLogin(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email y contraseña son requeridos' });
  }

  const result = await pool.query(
    'SELECT * FROM administradores WHERE email = $1 AND activo = true',
    [email.toLowerCase()]
  );

  if (result.rows.length === 0) {
    return res.status(401).json({ error: 'Credenciales incorrectas' });
  }

  const admin = result.rows[0];
  const passwordValido = await bcrypt.compare(password, admin.password_hash);

  if (!passwordValido) {
    return res.status(401).json({ error: 'Credenciales incorrectas' });
  }

  await pool.query(
    'UPDATE administradores SET ultimo_acceso = CURRENT_TIMESTAMP WHERE id = $1',
    [admin.id]
  );

  const token = jwt.sign(
    { id: admin.id, email: admin.email, rol: admin.rol },
    JWT_SECRET,
    { expiresIn: '8h' }
  );

  return res.json({
    token,
    admin: {
      id: admin.id,
      nombre: admin.nombre,
      email: admin.email,
      rol: admin.rol
    }
  });
}

// STATS
async function handleStats(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  const admin = verificarToken(req.headers.authorization);
  if (!admin) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  const totalEmpresas = await pool.query(
    'SELECT COUNT(*) as total FROM empresas WHERE activo = true'
  );

  const licitacionesHoy = await pool.query(
    `SELECT COUNT(*) as total, MAX(scrapeado_en) as ultimo_scraping
     FROM licitaciones
     WHERE DATE(fecha_publicacion AT TIME ZONE 'America/Santo_Domingo') =
           (CURRENT_TIMESTAMP AT TIME ZONE 'America/Santo_Domingo')::date`
  );

  const oportunidadesTotales = await pool.query(
    'SELECT COUNT(*) as total FROM resultados'
  );

  const emailsHoy = await pool.query(
    `SELECT COUNT(DISTINCT empresa_id) as total FROM resultados
     WHERE notificada = true
       AND DATE(created_at AT TIME ZONE 'America/Santo_Domingo') =
           (CURRENT_TIMESTAMP AT TIME ZONE 'America/Santo_Domingo')::date`
  );

  const analisisHoy = await pool.query(
    `SELECT COUNT(*) as total FROM resultados
     WHERE DATE(created_at AT TIME ZONE 'America/Santo_Domingo') =
           (CURRENT_TIMESTAMP AT TIME ZONE 'America/Santo_Domingo')::date`
  );

  const empresas = await pool.query(`
    SELECT
      e.id, e.nombre, e.dominio, e.plan, e.activo, e.trial_fin,
      u.email as usuario_email,
      COUNT(r.id) as oportunidades_count,
      (COUNT(r.id) * 1500)::bigint as tokens_usados_total
    FROM empresas e
    LEFT JOIN usuarios u ON u.empresa_id = e.id
    LEFT JOIN resultados r ON r.empresa_id = e.id
    GROUP BY e.id, e.nombre, e.dominio, e.plan, e.activo, e.trial_fin, u.email
    ORDER BY e.id
  `);

  const administradores = await pool.query(`
    SELECT id, nombre, email, rol, activo, creado_en, ultimo_acceso
    FROM administradores ORDER BY rol DESC, nombre
  `);

  const ultimoScraping = await pool.query(
    'SELECT MAX(scrapeado_en) as fecha FROM licitaciones'
  );

  const ultimoAnalisis = await pool.query(
    'SELECT MAX(created_at) as fecha FROM resultados'
  );

  const totalTokens = empresas.rows.reduce((sum, emp) =>
    sum + parseInt(emp.tokens_usados_total || 0), 0
  );

  return res.json({
    total_empresas: parseInt(totalEmpresas.rows[0].total),
    licitaciones_hoy: parseInt(licitacionesHoy.rows[0].total),
    oportunidades_totales: parseInt(oportunidadesTotales.rows[0].total),
    emails_enviados_hoy: parseInt(emailsHoy.rows[0].total),
    analisis_ia_hoy: parseInt(analisisHoy.rows[0].total),
    tokens_totales: totalTokens,
    ultimo_scraping: ultimoScraping.rows[0].fecha,
    ultimo_analisis: ultimoAnalisis.rows[0].fecha,
    empresas: empresas.rows,
    administradores: administradores.rows,
    admin_actual: { id: admin.id, email: admin.email, rol: admin.rol }
  });
}

// VERIFY
async function handleVerify(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  const decoded = verificarToken(req.headers.authorization);
  if (!decoded) {
    return res.status(401).json({ error: 'Token inválido' });
  }

  const result = await pool.query(
    'SELECT id, nombre, email, rol, activo FROM administradores WHERE id = $1',
    [decoded.id]
  );

  if (result.rows.length === 0 || !result.rows[0].activo) {
    return res.status(401).json({ error: 'Administrador no válido' });
  }

  const admin = result.rows[0];
  return res.json({
    id: admin.id,
    nombre: admin.nombre,
    email: admin.email,
    rol: admin.rol
  });
}

// DETALLE DE EMPRESA
async function handleDetalle(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  const admin = verificarToken(req.headers.authorization);
  if (!admin) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  const { empresa_id } = req.query;

  if (!empresa_id) {
    return res.status(400).json({ error: 'empresa_id es requerido' });
  }

  const empresa = await pool.query(`
    SELECT
      e.*,
      u.email as usuario_email,
      COUNT(DISTINCT r.id) as oportunidades_count
    FROM empresas e
    LEFT JOIN usuarios u ON u.empresa_id = e.id
    LEFT JOIN resultados r ON r.empresa_id = e.id
    WHERE e.id = $1
    GROUP BY e.id, u.email
  `, [empresa_id]);

  if (empresa.rows.length === 0) {
    return res.status(404).json({ error: 'Empresa no encontrada' });
  }

  const datos = empresa.rows[0];

  const descargasMes = await pool.query(`
    SELECT COUNT(*) as total
    FROM descargas
    WHERE empresa_id = $1
    AND DATE_TRUNC('month', descargado_en) = DATE_TRUNC('month', CURRENT_DATE)
  `, [empresa_id]);

  const analisisMes = await pool.query(`
    SELECT COUNT(*) as total
    FROM analisis_profundos
    WHERE empresa_id = $1
    AND DATE_TRUNC('month', analizado_en) = DATE_TRUNC('month', CURRENT_DATE)
  `, [empresa_id]);

  return res.json({
    id: datos.id,
    nombre: datos.nombre,
    dominio: datos.dominio,
    usuario_email: datos.usuario_email,
    plan: datos.plan,
    activo: datos.activo,
    trial_fin: datos.trial_fin,
    palabras_clave: datos.palabras_clave || [],
    palabras_exclusion: datos.palabras_exclusion || [],
    familias_unspsc: datos.familias_unspsc || [],
    usa_unspsc: datos.usa_unspsc,
    monto_minimo: datos.monto_minimo,
    oportunidades_count: parseInt(datos.oportunidades_count) || 0,
    descargas_mes: parseInt(descargasMes.rows[0].total) || 0,
    analisis_ia_mes: parseInt(analisisMes.rows[0].total) || 0
  });
}

// Planes que un administrador puede asignar desde el backoffice.
const PLANES_ASIGNABLES = [
  'free_trial', 'prueba_gratis', 'estandar', 'business',
  'enterprise_gold', 'enterprise_platinum', PLAN_TITANIUM, 'cancelado'
];

const NOMBRES_PLAN = {
  free_trial: 'Prueba gratuita', prueba_gratis: 'Prueba gratuita', estandar: 'Estándar',
  business: 'Business', enterprise_gold: 'Enterprise GOLD', enterprise_platinum: 'Enterprise PLATINUM',
  enterprise_titanium: 'Titanium', cancelado: 'Cancelado'
};

// Valida una fecha 'AAAA-MM-DD' (el campo "Acceso hasta" del backoffice).
function fechaValida(texto) {
  if (typeof texto !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(texto)) return false;
  const d = new Date(texto + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === texto;
}

function hoyISO() {
  return new Date().toISOString().slice(0, 10);
}

// ACTUALIZAR EMPRESA
async function handleActualizar(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  const admin = verificarToken(req.headers.authorization);
  if (!admin) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  const { empresa_id, plan: planRecibido, activo, acceso_hasta } = req.body;

  if (!empresa_id) {
    return res.status(400).json({ error: 'empresa_id es requerido' });
  }
  if (!planRecibido || !PLANES_ASIGNABLES.includes(planRecibido)) {
    return res.status(400).json({ error: 'Plan inválido' });
  }
  const plan = normalizarPlan(planRecibido);

  // Fecha de vencimiento: obligatoria para Titanium, opcional para la prueba gratuita.
  let accesoHasta = null;
  if (acceso_hasta) {
    if (!fechaValida(acceso_hasta)) {
      return res.status(400).json({ error: 'La fecha "Acceso hasta" no es válida' });
    }
    accesoHasta = acceso_hasta;
  }
  if (plan === PLAN_TITANIUM) {
    if (!accesoHasta) {
      return res.status(400).json({ error: 'El plan Titanium requiere una fecha "Acceso hasta"' });
    }
    if (accesoHasta < hoyISO()) {
      return res.status(400).json({ error: 'La fecha "Acceso hasta" debe ser hoy o una fecha futura' });
    }
  }
  const fijarFecha = planConVencimiento(plan) && accesoHasta;

  await pool.query(`
    UPDATE empresas
    SET plan = $1,
        activo = $2,
        max_familias_unspsc = $3,
        trial_inicio = CASE WHEN $4::date IS NOT NULL THEN COALESCE(trial_inicio, CURRENT_DATE) ELSE trial_inicio END,
        trial_fin = COALESCE($4::date, trial_fin)
    WHERE id = $5
  `, [plan, activo, maxFamiliasPlan(plan), fijarFecha ? accesoHasta : null, empresa_id]);

  console.log(`[ADMIN] Empresa ${empresa_id} actualizada: plan=${plan}, activo=${activo}, acceso_hasta=${fijarFecha ? accesoHasta : '-'} por admin ${admin.email}`);

  return res.json({ success: true, mensaje: 'Empresa actualizada correctamente' });
}

// RESETEAR CUOTA
async function handleResetearCuota(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  const admin = verificarToken(req.headers.authorization);
  if (!admin) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  const { empresa_id, tipo } = req.body;

  if (!empresa_id || !tipo) {
    return res.status(400).json({ error: 'empresa_id y tipo son requeridos' });
  }

  if (tipo === 'descargas') {
    await pool.query(`
      DELETE FROM descargas
      WHERE empresa_id = $1
      AND DATE_TRUNC('month', descargado_en) = DATE_TRUNC('month', CURRENT_DATE)
    `, [empresa_id]);
    console.log(`[ADMIN] Cuota de descargas reseteada para empresa ${empresa_id} por admin ${admin.email}`);
  } else if (tipo === 'analisis') {
    await pool.query(`
      DELETE FROM analisis_profundos
      WHERE empresa_id = $1
      AND DATE_TRUNC('month', analizado_en) = DATE_TRUNC('month', CURRENT_DATE)
    `, [empresa_id]);
    console.log(`[ADMIN] Cuota de análisis IA reseteada para empresa ${empresa_id} por admin ${admin.email}`);
  } else {
    return res.status(400).json({ error: 'Tipo inválido. Use "descargas" o "analisis"' });
  }

  return res.json({ success: true, mensaje: `Cuota de ${tipo} reseteada correctamente` });
}

// CREAR EMPRESA
async function handleCrearEmpresa(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  const admin = verificarToken(req.headers.authorization);
  if (!admin) {
    return res.status(401).json({ error: 'No autorizado' });
  }

  const { nombre, dominio, contacto_nombre, email, password, plan: planRecibido, palabras_clave, acceso_hasta } = req.body;

  if (!nombre || !contacto_nombre || !email || !password || !planRecibido) {
    return res.status(400).json({ error: 'Faltan campos obligatorios' });
  }
  if (!PLANES_ASIGNABLES.includes(planRecibido)) {
    return res.status(400).json({ error: 'Plan inválido' });
  }
  const plan = normalizarPlan(planRecibido);

  // Fecha de fin: Titanium la exige; la prueba gratuita usa 7 días si no se indica otra.
  let accesoHasta = null;
  if (acceso_hasta) {
    if (!fechaValida(acceso_hasta)) {
      return res.status(400).json({ error: 'La fecha "Acceso hasta" no es válida' });
    }
    accesoHasta = acceso_hasta;
  }
  if (plan === PLAN_TITANIUM) {
    if (!accesoHasta) {
      return res.status(400).json({ error: 'El plan Titanium requiere una fecha "Acceso hasta"' });
    }
    if (accesoHasta < hoyISO()) {
      return res.status(400).json({ error: 'La fecha "Acceso hasta" debe ser hoy o una fecha futura' });
    }
  }
  if (plan === 'free_trial' && !accesoHasta) {
    accesoHasta = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
  const conVencimiento = planConVencimiento(plan);

  try {
    const emailExiste = await pool.query(
      'SELECT id FROM usuarios WHERE email = $1',
      [email.toLowerCase()]
    );

    if (emailExiste.rows.length > 0) {
      return res.status(400).json({ error: 'Este email ya está registrado' });
    }

    const resultEmpresa = await pool.query(`
      INSERT INTO empresas (
        nombre, dominio, descripcion, plan, activo, palabras_clave,
        trial_inicio, trial_fin, max_familias_unspsc
      ) VALUES ($1, $2, $3, $4, true, $5, $6, $7, $8)
      RETURNING id
    `, [
      nombre,
      dominio || 'Sin dominio',
      '',
      plan,
      palabras_clave || [],
      conVencimiento ? hoyISO() : null,
      conVencimiento ? accesoHasta : null,
      maxFamiliasPlan(plan)
    ]);

    const empresaId = resultEmpresa.rows[0].id;
    const passwordHash = await bcrypt.hash(password, 10);

    await pool.query(`
      INSERT INTO usuarios (empresa_id, email, empresa, password_hash, rol, activo, email_confirmado)
      VALUES ($1, $2, $3, $4, $5, true, true)
    `, [empresaId, email.toLowerCase(), nombre, passwordHash, 'owner']);

    console.log(`[ADMIN] Nueva empresa creada: ${nombre} (ID: ${empresaId}) por admin ${admin.email}`);

    try {
      const resendApiKey = process.env.RESEND_API_KEY;
      if (resendApiKey) {
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${resendApiKey}` },
          body: JSON.stringify({
            from: 'Compita <no-reply@compita.umbusk.com>',
            to: [email],
            subject: '🎉 Bienvenido a Compita - Tus credenciales de acceso',
            html: `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px"><div style="background:linear-gradient(135deg,#667eea 0%,#764ba2 100%);padding:30px;text-align:center;border-radius:10px 10px 0 0"><h1 style="color:white;margin:0">🎉 ¡Bienvenido a Compita!</h1></div><div style="background:#f9fafb;padding:30px;border-radius:0 0 10px 10px"><p>Hola <strong>${contacto_nombre}</strong>,</p><p>Tu cuenta en Compita ha sido creada exitosamente.</p><div style="background:white;border-left:4px solid #667eea;padding:20px;margin:20px 0;border-radius:5px"><h3 style="margin-top:0;color:#667eea">📋 Tus credenciales:</h3><p><strong>Usuario:</strong> ${email}</p><p><strong>Contraseña temporal:</strong> <code style="background:#f3f4f6;padding:5px 10px;border-radius:4px">${password}</code></p><p><strong>Plan:</strong> ${NOMBRES_PLAN[plan] || plan}</p>${conVencimiento && accesoHasta ? `<p><strong>Acceso hasta:</strong> ${accesoHasta}</p>` : ''}</div><div style="text-align:center;margin:30px 0"><a href="${SITE_URL}/login.html" style="background:#667eea;color:white;padding:15px 30px;text-decoration:none;border-radius:5px;font-weight:bold;display:inline-block">🚀 Iniciar Sesión</a></div></div></body></html>`
          })
        });
      }
    } catch (emailError) {
      console.error('Error enviando email:', emailError);
    }

    return res.json({ success: true, empresa_id: empresaId, mensaje: 'Empresa creada exitosamente' });

  } catch (error) {
    console.error('Error al crear empresa:', error);
    return res.status(500).json({ error: 'Error al crear la empresa' });
  }
}

// DESACTIVAR EMPRESA
async function handleDesactivarEmpresa(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  const admin = verificarToken(req.headers.authorization);
  if (!admin) return res.status(401).json({ error: 'No autorizado' });
  const { empresa_id } = req.body;
  if (!empresa_id) return res.status(400).json({ error: 'empresa_id es requerido' });
  try {
    await pool.query('UPDATE empresas SET activo = false WHERE id = $1', [empresa_id]);
    await pool.query('UPDATE usuarios SET activo = false WHERE empresa_id = $1', [empresa_id]);
    console.log(`[ADMIN] Empresa ${empresa_id} desactivada por admin ${admin.email}`);
    return res.json({ success: true, mensaje: 'Empresa desactivada correctamente' });
  } catch (error) {
    return res.status(500).json({ error: 'Error al desactivar la empresa' });
  }
}

// REACTIVAR EMPRESA
async function handleReactivarEmpresa(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  const admin = verificarToken(req.headers.authorization);
  if (!admin) return res.status(401).json({ error: 'No autorizado' });
  const { empresa_id } = req.body;
  if (!empresa_id) return res.status(400).json({ error: 'empresa_id es requerido' });
  try {
    await pool.query('UPDATE empresas SET activo = true WHERE id = $1', [empresa_id]);
    await pool.query('UPDATE usuarios SET activo = true WHERE empresa_id = $1', [empresa_id]);
    console.log(`[ADMIN] Empresa ${empresa_id} reactivada por admin ${admin.email}`);
    return res.json({ success: true, mensaje: 'Empresa reactivada correctamente' });
  } catch (error) {
    return res.status(500).json({ error: 'Error al reactivar la empresa' });
  }
}

// ELIMINAR EMPRESA (HARD DELETE)
async function handleEliminarEmpresa(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  const admin = verificarToken(req.headers.authorization);
  if (!admin) return res.status(401).json({ error: 'No autorizado' });
  const { empresa_id } = req.body;
  if (!empresa_id) return res.status(400).json({ error: 'empresa_id es requerido' });
  try {
    const conteoResultados       = await pool.query('SELECT COUNT(*) as total FROM resultados WHERE empresa_id = $1', [empresa_id]);
    const conteoDescargas        = await pool.query('SELECT COUNT(*) as total FROM descargas WHERE empresa_id = $1', [empresa_id]);
    const conteoAnalisisProfundos= await pool.query('SELECT COUNT(*) as total FROM analisis_profundos WHERE empresa_id = $1', [empresa_id]);
    const conteoAnalisis         = await pool.query('SELECT COUNT(*) as total FROM analisis WHERE empresa_id = $1', [empresa_id]);
    const conteoUsuarios         = await pool.query('SELECT COUNT(*) as total FROM usuarios WHERE empresa_id = $1', [empresa_id]);
    // Todo o nada: si algo falla, no queda la empresa a medio borrar.
    // Incluye los datos de Platinum (analisis de pliegos, Perfil Licitador y uso mensual),
    // que antes quedaban enlazados y hacian fallar el borrado.
    const cliente = await pool.connect();
    try {
      await cliente.query('BEGIN');
      await cliente.query('DELETE FROM analisis WHERE empresa_id = $1', [empresa_id]);
      await cliente.query('DELETE FROM analisis_profundos WHERE empresa_id = $1', [empresa_id]);
      await cliente.query('DELETE FROM analisis_pliegos WHERE empresa_id = $1', [empresa_id]);
      await cliente.query('DELETE FROM perfil_licitador WHERE empresa_id = $1', [empresa_id]);
      await cliente.query('DELETE FROM uso_mensual WHERE empresa_id = $1', [empresa_id]);
      await cliente.query('DELETE FROM descargas WHERE empresa_id = $1', [empresa_id]);
      await cliente.query('DELETE FROM resultados WHERE empresa_id = $1', [empresa_id]);
      const usuariosEmpresa = await cliente.query('SELECT id FROM usuarios WHERE empresa_id = $1', [empresa_id]);
      for (const u of usuariosEmpresa.rows) {
        await cliente.query('DELETE FROM invitaciones_referido WHERE referidor_id = $1', [u.id]);
        await cliente.query('DELETE FROM referidos WHERE referidor_id = $1 OR referido_id = $1', [u.id]);
      }
      await cliente.query('DELETE FROM usuarios WHERE empresa_id = $1', [empresa_id]);
      await cliente.query('DELETE FROM empresas WHERE id = $1', [empresa_id]);
      await cliente.query('COMMIT');
    } catch (e) {
      await cliente.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      cliente.release();
    }
    const detalles = `Registros eliminados:\n- ${conteoUsuarios.rows[0].total} usuarios\n- ${conteoResultados.rows[0].total} oportunidades\n- ${conteoDescargas.rows[0].total} descargas\n- ${conteoAnalisisProfundos.rows[0].total} análisis profundos\n- ${conteoAnalisis.rows[0].total} análisis`;
    console.log(`[ADMIN] Empresa ${empresa_id} ELIMINADA por admin ${admin.email}`);
    return res.json({ success: true, mensaje: 'Empresa eliminada permanentemente', detalles });
  } catch (error) {
    console.error(`[ADMIN] Error eliminando empresa ${empresa_id}:`, error);
    return res.status(500).json({ error: 'Error al eliminar la empresa: ' + error.message });
  }
}

// EJECUTAR SCRAPING
async function handleEjecutarScraping(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  const admin = verificarToken(req.headers.authorization);
  if (!admin) return res.status(401).json({ error: 'No autorizado' });
  try {
    const githubToken = process.env.GITHUB_DISPATCH_TOKEN;
    const response = await fetch(
      `https://api.github.com/repos/umbusk1/compita/actions/workflows/scraping-diario.yml/dispatches`,
      {
        method: 'POST',
        headers: { 'Accept': 'application/vnd.github.v3+json', 'Authorization': `Bearer ${githubToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref: 'main' })
      }
    );
    if (response.status === 204) {
      console.log(`[ADMIN] Scraping ejecutado manualmente por admin ${admin.email}`);
      return res.json({ success: true, mensaje: 'Scraping iniciado correctamente. Revisa GitHub Actions para ver el progreso.' });
    } else {
      return res.status(500).json({ error: `Error al ejecutar scraping (GitHub respondió ${response.status})` });
    }
  } catch (error) {
    return res.status(500).json({ error: 'Error al ejecutar scraping' });
  }
}

// EJECUTAR ANÁLISIS
async function handleEjecutarAnalisis(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  const admin = verificarToken(req.headers.authorization);
  if (!admin) return res.status(401).json({ error: 'No autorizado' });
  try {
    const githubToken = process.env.GITHUB_DISPATCH_TOKEN;
    const response = await fetch(
      `https://api.github.com/repos/umbusk1/compita/actions/workflows/analisis-diario.yml/dispatches`,
      {
        method: 'POST',
        headers: { 'Accept': 'application/vnd.github.v3+json', 'Authorization': `Bearer ${githubToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ref: 'main' })
      }
    );
    if (response.status === 204) {
      console.log(`[ADMIN] Análisis ejecutado manualmente por admin ${admin.email}`);
      return res.json({ success: true, mensaje: 'Análisis iniciado correctamente. Revisa GitHub Actions para ver el progreso.' });
    } else {
      return res.status(500).json({ error: `Error al ejecutar análisis (GitHub respondió ${response.status})` });
    }
  } catch (error) {
    return res.status(500).json({ error: 'Error al ejecutar análisis' });
  }
}

// INVITAR ADMINISTRADOR
async function handleInvitarAdmin(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  const admin = verificarToken(req.headers.authorization);
  if (!admin) return res.status(401).json({ error: 'No autorizado' });
  if (admin.rol !== 'superadmin') return res.status(403).json({ error: 'Solo los superadministradores pueden invitar otros administradores' });
  const { nombre, email, password, rol } = req.body;
  if (!nombre || !email || !password || !rol) return res.status(400).json({ error: 'Faltan campos obligatorios' });
  if (!['admin', 'superadmin'].includes(rol)) return res.status(400).json({ error: 'Rol inválido' });
  try {
    const emailExiste = await pool.query('SELECT id FROM administradores WHERE email = $1', [email.toLowerCase()]);
    if (emailExiste.rows.length > 0) return res.status(400).json({ error: 'Este email ya está registrado como administrador' });
    const passwordHash = await bcrypt.hash(password, 10);
    const result = await pool.query(`
      INSERT INTO administradores (nombre, email, password_hash, rol, activo, invitado_por)
      VALUES ($1, $2, $3, $4, true, $5) RETURNING id
    `, [nombre, email.toLowerCase(), passwordHash, rol, admin.id]);
    const nuevoAdminId = result.rows[0].id;
    console.log(`[ADMIN] Nuevo administrador creado: ${nombre} (${rol}) por ${admin.email}`);
    try {
      const resendApiKey = process.env.RESEND_API_KEY;
      if (resendApiKey) {
        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${resendApiKey}` },
          body: JSON.stringify({
            from: 'Compita <no-reply@compita.umbusk.com>',
            to: [email],
            subject: '🔐 Acceso al Dashboard Admin de Compita',
            html: `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px"><div style="background:linear-gradient(135deg,#9333ea 0%,#7c3aed 100%);padding:30px;text-align:center;border-radius:10px 10px 0 0"><h1 style="color:white;margin:0">🔐 Acceso Admin - Compita</h1></div><div style="background:#f9fafb;padding:30px;border-radius:0 0 10px 10px"><p>Hola <strong>${nombre}</strong>,</p><p>Has sido invitado como <strong>${rol === 'superadmin' ? 'Superadministrador' : 'Administrador'}</strong> del sistema Compita.</p><div style="background:white;border-left:4px solid #9333ea;padding:20px;margin:20px 0;border-radius:5px"><h3 style="margin-top:0;color:#9333ea">📋 Tus credenciales:</h3><p><strong>Email:</strong> ${email}</p><p><strong>Contraseña temporal:</strong> <code style="background:#f3f4f6;padding:5px 10px;border-radius:4px">${password}</code></p><p><strong>Rol:</strong> ${rol === 'superadmin' ? 'Superadministrador' : 'Administrador'}</p></div><div style="text-align:center;margin:30px 0"><a href="${SITE_URL}/admin-login.html" style="background:#9333ea;color:white;padding:15px 30px;text-decoration:none;border-radius:5px;font-weight:bold;display:inline-block">🔐 Acceder al Dashboard</a></div></div></body></html>`
          })
        });
      }
    } catch (emailError) {
      console.error('Error enviando email:', emailError);
    }
    return res.json({ success: true, admin_id: nuevoAdminId, mensaje: 'Administrador invitado exitosamente' });
  } catch (error) {
    return res.status(500).json({ error: 'Error al invitar administrador' });
  }
}

// ============================================================================
// NUEVO — CONTINGENCIA: LEER ESTADO DEL SISTEMA
// ============================================================================
async function handleEstadoSistema(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Método no permitido' });
  const admin = verificarToken(req.headers.authorization);
  if (!admin) return res.status(401).json({ error: 'No autorizado' });

  try {
    const result = await pool.query(`
      SELECT
        estado, motivo, notas,
        fecha_falla, fecha_alerta_admin,
        fecha_notificacion_usuarios,
        alerta_admin_enviada,
        notificacion_usuarios_enviada,
        modal_activo, abortado_por_admin,
        actualizado_en
      FROM sistema_estado
      WHERE id = 1
    `);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'No se encontró registro de sistema_estado' });
    }

    return res.json(result.rows[0]);
  } catch (error) {
    console.error('Error leyendo sistema_estado:', error);
    return res.status(500).json({ error: 'Error al leer el estado del sistema' });
  }
}

// ============================================================================
// NUEVO — CONTINGENCIA: ABORTAR NOTIFICACIÓN A USUARIOS
// ============================================================================
async function handleAbortarContingencia(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  const admin = verificarToken(req.headers.authorization);
  if (!admin) return res.status(401).json({ error: 'No autorizado' });

  try {
    // Solo se puede abortar si está en ALERTA_PENDIENTE
    const check = await pool.query('SELECT estado FROM sistema_estado WHERE id = 1');
    const estado = check.rows[0]?.estado;

    if (estado !== 'ALERTA_PENDIENTE') {
      return res.status(400).json({
        error: `No se puede abortar: el estado actual es "${estado}". Solo se puede abortar en estado ALERTA_PENDIENTE.`
      });
    }

    await pool.query(`
      UPDATE sistema_estado SET
        abortado_por_admin = TRUE,
        notas              = $1,
        actualizado_en     = NOW()
      WHERE id = 1
    `, [`Abortado por ${admin.email} el ${new Date().toLocaleString('es-DO')}`]);

    console.log(`[ADMIN] Contingencia ABORTADA por admin ${admin.email}`);

    return res.json({
      success: true,
      mensaje: 'Notificación a usuarios abortada correctamente. El sistema permanece en monitoreo.'
    });
  } catch (error) {
    console.error('Error abortando contingencia:', error);
    return res.status(500).json({ error: 'Error al abortar la contingencia' });
  }
}

// ============================================================================
// NUEVO — CONTINGENCIA: RESTAURAR SISTEMA MANUALMENTE
// ============================================================================
async function handleRestaurarSistema(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  const admin = verificarToken(req.headers.authorization);
  if (!admin) return res.status(401).json({ error: 'No autorizado' });

  try {
    await pool.query(`
      UPDATE sistema_estado SET
        estado             = 'NORMAL',
        motivo             = NULL,
        modal_activo       = FALSE,
        abortado_por_admin = FALSE,
        notas              = $1,
        actualizado_en     = NOW()
      WHERE id = 1
    `, [`Restaurado manualmente por ${admin.email} el ${new Date().toLocaleString('es-DO')}`]);

    console.log(`[ADMIN] Sistema restaurado a NORMAL manualmente por admin ${admin.email}`);

    return res.json({
      success: true,
      mensaje: 'Sistema restaurado a NORMAL. El modal ha sido desactivado.'
    });
  } catch (error) {
    console.error('Error restaurando sistema:', error);
    return res.status(500).json({ error: 'Error al restaurar el sistema' });
  }
}
