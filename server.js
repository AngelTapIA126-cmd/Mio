const path = require('path');
const fs = require('fs');

// En desarrollo, las variables se leen del archivo .env (no se sube a git).
// En producción (Railway) no hay .env: las variables vienen de la plataforma.
const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;

// Clave para firmar las sesiones. Debe venir de la variable de entorno JWT_SECRET.
// Si no está configurada se genera una aleatoria: funciona, pero al reiniciar el
// servidor todas las sesiones se cierran.
const SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
if (!process.env.JWT_SECRET) {
  console.log('⚠️  JWT_SECRET no configurada: se usa una clave aleatoria (las sesiones se cierran al reiniciar)');
}

// Supabase (si no hay credenciales, las imágenes se guardan en /uploads local)
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_KEY
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)
  : null;
if (!supabase) console.log('⚠️  Sin credenciales de Supabase: imágenes en carpeta uploads/');

// Solo se aceptan imágenes; la extensión se toma del tipo, no del nombre del archivo
const TIPOS_IMAGEN = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif'
};
const MAX_IMAGEN_MB = 10;

// Función para subir imagen (Supabase o disco local)
async function subirImagen(file) {
  if (!file) return null;
  const filename = Date.now() + '-' + crypto.randomBytes(6).toString('hex') + TIPOS_IMAGEN[file.mimetype];
  if (!supabase) {
    await fs.promises.writeFile(path.join(__dirname, 'uploads', filename), file.buffer);
    return filename;
  }
  const { error } = await supabase.storage
    .from('uploads')
    .upload(filename, file.buffer, {
      contentType: file.mimetype,
      upsert: false
    });
  if (error) throw error;
  const { data: urlData } = supabase.storage
    .from('uploads')
    .getPublicUrl(filename);
  return urlData.publicUrl;
}

// Middlewares
app.set('trust proxy', 1); // Railway pasa la IP real del visitante en X-Forwarded-For
app.use(cors());
app.use(express.json());

// Cabeceras de seguridad básicas
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');   // el navegador no "adivina" el tipo de archivo
  res.set('X-Frame-Options', 'DENY');             // la app no se puede incrustar en otra página
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Conexión MySQL con pool: si MySQL se reinicia o corta una conexión,
// el pool la descarta y abre otra en la siguiente consulta (el servidor no se cae)
const db = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'drivergo',
  port: process.env.DB_PORT || 3306,
  waitForConnections: true,
  connectionLimit: 10,
  enableKeepAlive: true
});

db.getConnection((err, conn) => {
  if (err) { console.error('❌ Error BD (¿está encendido MySQL?):', err.code || err.message); return; }
  console.log('✅ Base de datos MySQL conectada');
  conn.release();
});

// Multer config - memoria, solo imágenes y con tamaño máximo
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: MAX_IMAGEN_MB * 1024 * 1024, files: 2 },
  fileFilter: (req, file, cb) => {
    if (TIPOS_IMAGEN[file.mimetype]) cb(null, true);
    else cb(new Error('TIPO_IMAGEN_INVALIDO'));
  }
});

// Helper query
function query(sql, params) {
  return new Promise((resolve, reject) => {
    db.query(sql, params, (err, results) => {
      if (err) reject(err);
      else resolve(results);
    });
  });
}

// Errores internos: se registran en el servidor, pero al cliente no se le
// muestran detalles (consultas SQL, nombres de tablas, etc.)
function errorServidor(res, err) {
  console.error(err);
  res.status(500).json({ error: 'Error interno del servidor' });
}

// ==================== AUTENTICACIÓN Y PERMISOS ====================

function authMiddleware(req, res, next) {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Token requerido' });
  try {
    req.user = jwt.verify(token, SECRET, { algorithms: ['HS256'] });
    next();
  } catch {
    res.status(401).json({ error: 'Token inválido' });
  }
}

// Un negocio desactivado por el admin ya no puede operar aunque tenga sesión abierta
async function verificarNegocioActivo(req, res, next) {
  if (req.user.tipo !== 'negocio') return next();
  try {
    const rows = await query('SELECT activo FROM negocios WHERE id = ?', [req.user.id]);
    if (!rows.length || !rows[0].activo)
      return res.status(403).json({ error: 'Tu negocio está desactivado' });
    next();
  } catch (err) { errorServidor(res, err); }
}

// auth('negocio'), auth('cliente', 'negocio'), etc.: exige sesión y uno de esos tipos de usuario.
// Importante porque los id de clientes, negocios y admins se repiten entre tablas.
function auth(...tipos) {
  return [
    authMiddleware,
    (req, res, next) => {
      if (!tipos.includes(req.user.tipo))
        return res.status(403).json({ error: 'No tienes permiso para esta acción' });
      next();
    },
    verificarNegocioActivo
  ];
}

function firmarToken(id, tipo) {
  return jwt.sign({ id, tipo }, SECRET, { expiresIn: '30d', algorithm: 'HS256' });
}

// Límite de intentos de inicio de sesión fallidos: 10 cada 15 minutos por IP y tipo de login
const VENTANA_LOGIN_MS = 15 * 60 * 1000;
const MAX_INTENTOS_LOGIN = 10;
const intentosLogin = new Map();

function limitarLogin(req, res, next) {
  const clave = req.ip + '|' + req.path;
  const ahora = Date.now();
  let registro = intentosLogin.get(clave);
  if (!registro || ahora - registro.desde > VENTANA_LOGIN_MS) {
    registro = { fallidos: 0, desde: ahora };
    intentosLogin.set(clave, registro);
  }
  if (registro.fallidos >= MAX_INTENTOS_LOGIN)
    return res.status(429).json({ error: 'Demasiados intentos. Intenta de nuevo en unos minutos.' });
  req.claveLogin = clave;
  next();
}
function loginFallido(req) {
  const r = intentosLogin.get(req.claveLogin);
  if (r) r.fallidos++;
}
function loginExitoso(req) {
  intentosLogin.delete(req.claveLogin);
}
// Limpieza periódica para que el mapa no crezca sin límite
setInterval(() => {
  const ahora = Date.now();
  for (const [clave, r] of intentosLogin) if (ahora - r.desde > VENTANA_LOGIN_MS) intentosLogin.delete(clave);
}, VENTANA_LOGIN_MS).unref();

// ==================== VALIDACIONES ====================

const esEnteroPositivo = v => Number.isInteger(Number(v)) && Number(v) > 0;
const esNumeroNoNegativo = v => v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0;

function validarProducto({ nombre, precio, unidades }) {
  if (!nombre || !String(nombre).trim()) return 'El nombre es requerido';
  if (!esNumeroNoNegativo(precio)) return 'El precio debe ser un número mayor o igual a 0';
  if (unidades !== undefined && unidades !== '' && !(Number.isInteger(Number(unidades)) && Number(unidades) >= 0))
    return 'Las unidades deben ser un número entero mayor o igual a 0';
  return null;
}

// ==================== CLIENTES ====================

app.post('/api/clientes/registro', async (req, res) => {
  const { nombres, apellidos, telefono, password } = req.body;
  if (!nombres || !apellidos || !telefono || !password)
    return res.status(400).json({ error: 'Todos los campos son requeridos' });
  try {
    const hash = await bcrypt.hash(password, 10);
    const result = await query(
      'INSERT INTO clientes (nombres, apellidos, telefono, password) VALUES (?,?,?,?)',
      [nombres, apellidos, telefono, hash]
    );
    const token = firmarToken(result.insertId, 'cliente');
    res.json({ ok: true, token, id: result.insertId, nombres });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'El teléfono ya está registrado' });
    errorServidor(res, err);
  }
});

app.post('/api/clientes/login', limitarLogin, async (req, res) => {
  const { telefono, password } = req.body;
  try {
    const rows = await query('SELECT * FROM clientes WHERE telefono = ?', [telefono]);
    const ok = rows.length && await bcrypt.compare(String(password || ''), rows[0].password);
    if (!ok) {
      loginFallido(req);
      return res.status(400).json({ error: 'Teléfono o contraseña incorrectos' });
    }
    loginExitoso(req);
    const token = firmarToken(rows[0].id, 'cliente');
    res.json({ ok: true, token, id: rows[0].id, nombres: rows[0].nombres });
  } catch (err) { errorServidor(res, err); }
});

app.get('/api/clientes/perfil', auth('cliente'), async (req, res) => {
  try {
    const rows = await query('SELECT id, nombres, apellidos, telefono, created_at FROM clientes WHERE id = ?', [req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Cliente no encontrado' });
    const pedidos = await query('SELECT COUNT(*) as total FROM pedidos WHERE cliente_id = ?', [req.user.id]);
    res.json({ ...rows[0], total_pedidos: pedidos[0].total });
  } catch (err) { errorServidor(res, err); }
});

// ==================== NEGOCIOS ====================

app.post('/api/negocios/registro', upload.single('imagen'), async (req, res) => {
  const { nombre, tipo, direccion, telefono, password } = req.body;
  if (!nombre || !tipo || !direccion || !telefono || !password)
    return res.status(400).json({ error: 'Todos los campos son requeridos' });
  try {
    const hash = await bcrypt.hash(password, 10);
    const imagen = await subirImagen(req.file);
    const result = await query(
      'INSERT INTO negocios (nombre, tipo, direccion, telefono, password, imagen) VALUES (?,?,?,?,?,?)',
      [nombre, tipo, direccion, telefono, hash, imagen]
    );
    const token = firmarToken(result.insertId, 'negocio');
    res.json({ ok: true, token, id: result.insertId, nombre });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'El teléfono ya está registrado' });
    errorServidor(res, err);
  }
});

app.post('/api/negocios/login', limitarLogin, async (req, res) => {
  const { telefono, password } = req.body;
  try {
    const rows = await query('SELECT * FROM negocios WHERE telefono = ?', [telefono]);
    const ok = rows.length && await bcrypt.compare(String(password || ''), rows[0].password);
    if (!ok) {
      loginFallido(req);
      return res.status(400).json({ error: 'Teléfono o contraseña incorrectos' });
    }
    loginExitoso(req);
    if (!rows[0].activo)
      return res.status(403).json({ error: 'Tu negocio fue desactivado por el administrador' });
    const token = firmarToken(rows[0].id, 'negocio');
    res.json({ ok: true, token, id: rows[0].id, nombre: rows[0].nombre });
  } catch (err) { errorServidor(res, err); }
});

app.get('/api/negocios/perfil', auth('negocio'), async (req, res) => {
  try {
    const rows = await query('SELECT id, nombre, tipo, direccion, telefono, imagen, created_at FROM negocios WHERE id = ?', [req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Negocio no encontrado' });
    const productos = await query('SELECT COUNT(*) as total FROM productos WHERE negocio_id = ? AND activo = 1', [req.user.id]);
    const pedidos = await query('SELECT COUNT(*) as total FROM pedidos WHERE negocio_id = ?', [req.user.id]);
    res.json({ ...rows[0], total_productos: productos[0].total, total_pedidos: pedidos[0].total });
  } catch (err) { errorServidor(res, err); }
});

app.get('/api/negocios', async (req, res) => {
  try {
    const rows = await query('SELECT id, nombre, tipo, direccion, imagen FROM negocios WHERE activo = 1', []);
    res.json(rows);
  } catch (err) { errorServidor(res, err); }
});

app.get('/api/negocios/tipo/:tipo', async (req, res) => {
  try {
    const rows = await query('SELECT id, nombre, tipo, direccion, imagen FROM negocios WHERE tipo = ? AND activo = 1', [req.params.tipo]);
    res.json(rows);
  } catch (err) { errorServidor(res, err); }
});

// ==================== PRODUCTOS ====================

app.get('/api/productos/:negocio_id', async (req, res) => {
  try {
    const rows = await query('SELECT * FROM productos WHERE negocio_id = ? AND activo = 1', [req.params.negocio_id]);
    res.json(rows);
  } catch (err) { errorServidor(res, err); }
});

app.post('/api/productos', auth('negocio'), upload.single('imagen'), async (req, res) => {
  const { nombre, precio, descripcion, unidades } = req.body;
  const error = validarProducto(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const imagen = await subirImagen(req.file);
    const result = await query(
      'INSERT INTO productos (negocio_id, nombre, precio, descripcion, unidades, imagen) VALUES (?,?,?,?,?,?)',
      [req.user.id, String(nombre).trim(), Number(precio), descripcion || null, Number(unidades) || 0, imagen]
    );
    res.json({ ok: true, id: result.insertId });
  } catch (err) { errorServidor(res, err); }
});

// Solo el negocio dueño puede editar el producto. La imagen solo cambia si se
// sube una nueva; ya no se acepta un texto "imagen_actual" enviado por el navegador.
app.put('/api/productos/:id', auth('negocio'), upload.single('imagen'), async (req, res) => {
  const { nombre, precio, descripcion, unidades } = req.body;
  const error = validarProducto(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const rows = await query('SELECT id FROM productos WHERE id = ? AND negocio_id = ?', [req.params.id, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Producto no encontrado' });
    const imagenNueva = await subirImagen(req.file);
    await query(
      'UPDATE productos SET nombre=?, precio=?, descripcion=?, unidades=?, imagen=COALESCE(?, imagen) WHERE id=? AND negocio_id=?',
      [String(nombre).trim(), Number(precio), descripcion || null, Number(unidades) || 0, imagenNueva, req.params.id, req.user.id]
    );
    res.json({ ok: true });
  } catch (err) { errorServidor(res, err); }
});

app.delete('/api/productos/:id', auth('negocio'), async (req, res) => {
  try {
    const result = await query('UPDATE productos SET activo = 0 WHERE id = ? AND negocio_id = ?', [req.params.id, req.user.id]);
    if (!result.affectedRows) return res.status(404).json({ error: 'Producto no encontrado' });
    res.json({ ok: true });
  } catch (err) { errorServidor(res, err); }
});

// ==================== PEDIDOS ====================

const COSTO_ENVIO_DOMICILIO = 30;
const TASA_IMPUESTOS = 0.02;
const MAX_CANTIDAD_POR_PRODUCTO = 99;
const redondear = n => Math.round(n * 100) / 100;

// Los precios y el subtotal se calculan con los datos de la base, no con lo
// que manda el navegador.
app.post('/api/pedidos', auth('cliente'), async (req, res) => {
  const { negocio_id, items } = req.body;
  const tipo_entrega = req.body.tipo_entrega || 'domicilio';
  const cliente_id = req.user.id;

  if (!['domicilio', 'recoger'].includes(tipo_entrega))
    return res.status(400).json({ error: 'Tipo de entrega inválido' });
  const direccion_envio = tipo_entrega === 'domicilio' ? String(req.body.direccion_envio || '').trim() : null;
  if (tipo_entrega === 'domicilio' && !direccion_envio)
    return res.status(400).json({ error: 'La dirección de envío es requerida' });
  if (direccion_envio && direccion_envio.length > 255)
    return res.status(400).json({ error: 'La dirección es demasiado larga' });
  if (!esEnteroPositivo(negocio_id))
    return res.status(400).json({ error: 'Negocio inválido' });
  if (!Array.isArray(items) || !items.length)
    return res.status(400).json({ error: 'El pedido no tiene productos' });

  // Juntar cantidades por producto y validarlas
  const cantidades = new Map();
  for (const item of items) {
    if (!esEnteroPositivo(item?.producto_id) || !esEnteroPositivo(item?.cantidad))
      return res.status(400).json({ error: 'Producto o cantidad inválidos' });
    const id = Number(item.producto_id);
    cantidades.set(id, (cantidades.get(id) || 0) + Number(item.cantidad));
  }
  for (const c of cantidades.values())
    if (c > MAX_CANTIDAD_POR_PRODUCTO)
      return res.status(400).json({ error: `Máximo ${MAX_CANTIDAD_POR_PRODUCTO} unidades por producto` });

  try {
    const negocio = await query('SELECT id FROM negocios WHERE id = ? AND activo = 1', [negocio_id]);
    if (!negocio.length) return res.status(400).json({ error: 'El negocio no está disponible' });

    const productos = await query(
      'SELECT id, precio FROM productos WHERE negocio_id = ? AND activo = 1 AND id IN (?)',
      [negocio_id, [...cantidades.keys()]]
    );
    if (productos.length !== cantidades.size)
      return res.status(400).json({ error: 'Algún producto ya no está disponible en este negocio' });

    const lineas = productos.map(p => ({
      producto_id: p.id,
      cantidad: cantidades.get(p.id),
      precio_unitario: Number(p.precio)
    }));
    const subtotal = redondear(lineas.reduce((s, l) => s + l.precio_unitario * l.cantidad, 0));
    const costo_envio = tipo_entrega === 'domicilio' ? COSTO_ENVIO_DOMICILIO : 0;
    const impuestos = redondear(subtotal * TASA_IMPUESTOS);
    const total = redondear(subtotal + costo_envio + impuestos);

    const result = await query(
      'INSERT INTO pedidos (cliente_id, negocio_id, tipo_entrega, direccion_envio, subtotal, costo_envio, impuestos, total) VALUES (?,?,?,?,?,?,?,?)',
      [cliente_id, negocio_id, tipo_entrega, direccion_envio, subtotal, costo_envio, impuestos, total]
    );
    const pedido_id = result.insertId;
    for (const l of lineas) {
      await query(
        'INSERT INTO pedido_items (pedido_id, producto_id, cantidad, precio_unitario) VALUES (?,?,?,?)',
        [pedido_id, l.producto_id, l.cantidad, l.precio_unitario]
      );
    }
    res.json({ ok: true, pedido_id, tipo_entrega, subtotal, costo_envio, impuestos, total });
  } catch (err) { errorServidor(res, err); }
});

// Datos de la devolución que se agregan a cada pedido (LEFT JOIN devoluciones d).
// segundos_desde_entrega se calcula con la hora de MySQL para no depender del reloj del celular.
const CAMPOS_DEVOLUCION = `d.id AS devolucion_id, d.estado AS devolucion_estado, d.motivo AS devolucion_motivo,
  d.comentario AS devolucion_comentario, d.respuesta AS devolucion_respuesta,
  TIMESTAMPDIFF(SECOND, p.entregado_at, NOW()) AS segundos_desde_entrega`;

app.get('/api/pedidos/cliente', auth('cliente'), async (req, res) => {
  try {
    const rows = await query(
      `SELECT p.*, n.nombre as negocio_nombre, ${CAMPOS_DEVOLUCION}
       FROM pedidos p JOIN negocios n ON p.negocio_id = n.id LEFT JOIN devoluciones d ON d.pedido_id = p.id
       WHERE p.cliente_id = ? ORDER BY p.created_at DESC`,
      [req.user.id]
    );
    res.json(rows);
  } catch (err) { errorServidor(res, err); }
});

app.get('/api/pedidos/negocio', auth('negocio'), async (req, res) => {
  try {
    const rows = await query(
      `SELECT p.*, c.nombres as cliente_nombre, c.apellidos as cliente_apellidos, ${CAMPOS_DEVOLUCION}
       FROM pedidos p JOIN clientes c ON p.cliente_id = c.id LEFT JOIN devoluciones d ON d.pedido_id = p.id
       WHERE p.negocio_id = ? ORDER BY p.created_at DESC`,
      [req.user.id]
    );
    res.json(rows);
  } catch (err) { errorServidor(res, err); }
});

// ¿El usuario puede ver/modificar este pedido? Cliente: si es suyo. Negocio: si es de su negocio.
function esParticipante(user, pedido) {
  if (user.tipo === 'cliente') return pedido.cliente_id === user.id;
  if (user.tipo === 'negocio') return pedido.negocio_id === user.id;
  return user.tipo === 'admin';
}

app.get('/api/pedidos/:id', auth('cliente', 'negocio', 'admin'), async (req, res) => {
  try {
    const rows = await query(
      `SELECT p.*, c.nombres as cliente_nombre, c.apellidos as cliente_apellidos, n.nombre as negocio_nombre, ${CAMPOS_DEVOLUCION}
       FROM pedidos p JOIN clientes c ON p.cliente_id = c.id JOIN negocios n ON p.negocio_id = n.id
       LEFT JOIN devoluciones d ON d.pedido_id = p.id WHERE p.id = ?`,
      [req.params.id]
    );
    if (!rows.length || !esParticipante(req.user, rows[0]))
      return res.status(404).json({ error: 'Pedido no encontrado' });
    const items = await query(
      'SELECT pi.*, prod.nombre, prod.imagen FROM pedido_items pi JOIN productos prod ON pi.producto_id = prod.id WHERE pi.pedido_id = ?',
      [req.params.id]
    );
    res.json({ ...rows[0], items });
  } catch (err) { errorServidor(res, err); }
});

const ESTADOS_PEDIDO = ['pendiente', 'recibido', 'buscando_repartidor', 'en_proceso',
  'en_camino', 'listo_recoger', 'entregado', 'cancelado'];
// 'devuelto' no está en ESTADOS_PEDIDO: solo se llega aceptando una devolución
const ESTADOS_FINALES = ['entregado', 'cancelado', 'devuelto'];

// Cliente: solo puede cancelar su propio pedido (en cualquier momento antes de entregarse).
// Negocio: solo puede actualizar pedidos de su negocio.
// Un pedido entregado o cancelado ya no cambia.
app.put('/api/pedidos/:id/estado', auth('cliente', 'negocio'), async (req, res) => {
  const { estado } = req.body;
  if (!ESTADOS_PEDIDO.includes(estado))
    return res.status(400).json({ error: 'Estado inválido' });
  try {
    const rows = await query('SELECT cliente_id, negocio_id, estado FROM pedidos WHERE id = ?', [req.params.id]);
    if (!rows.length || !esParticipante(req.user, rows[0]))
      return res.status(404).json({ error: 'Pedido no encontrado' });
    if (req.user.tipo === 'cliente' && estado !== 'cancelado')
      return res.status(403).json({ error: 'Solo puedes cancelar tu pedido' });
    if (ESTADOS_FINALES.includes(rows[0].estado))
      return res.status(400).json({ error: 'El pedido ya fue ' + rows[0].estado });
    // La hora de entrega cuenta para el límite de 20 min de devolución
    await query(
      'UPDATE pedidos SET estado = ?, entregado_at = IF(? = \'entregado\', NOW(), entregado_at) WHERE id = ?',
      [estado, estado, req.params.id]
    );
    res.json({ ok: true });
  } catch (err) { errorServidor(res, err); }
});

// El negocio marca "ya tengo repartidor" (solo domicilio). No se guarda ningún dato del repartidor.
app.put('/api/pedidos/:id/repartidor', auth('negocio'), async (req, res) => {
  try {
    const rows = await query('SELECT negocio_id, tipo_entrega, estado FROM pedidos WHERE id = ?', [req.params.id]);
    if (!rows.length || rows[0].negocio_id !== req.user.id)
      return res.status(404).json({ error: 'Pedido no encontrado' });
    const pedido = rows[0];
    if (pedido.tipo_entrega !== 'domicilio')
      return res.status(400).json({ error: 'Los pedidos para recoger no llevan repartidor' });
    if (pedido.estado !== 'buscando_repartidor')
      return res.status(400).json({ error: 'El pedido no está buscando repartidor' });
    await query(
      'UPDATE pedidos SET repartidor_asignado = 1, repartidor_asignado_at = NOW(), estado = ? WHERE id = ?',
      ['en_proceso', req.params.id]
    );
    res.json({ ok: true });
  } catch (err) { errorServidor(res, err); }
});

// ==================== DEVOLUCIONES ====================

const MINUTOS_DEVOLUCION = 20;
const MOTIVOS_DEVOLUCION = ['incompleto', 'mal_estado', 'equivocado', 'otro'];

function textoOpcional(valor, max) {
  const t = String(valor ?? '').trim();
  return t ? t.slice(0, max) : null;
}

// El cliente pide la devolución de su pedido entregado (una sola vez, dentro de los 20 min)
app.post('/api/pedidos/:id/devolucion', auth('cliente'), async (req, res) => {
  const { motivo } = req.body;
  const comentario = textoOpcional(req.body.comentario, 500);
  if (!MOTIVOS_DEVOLUCION.includes(motivo))
    return res.status(400).json({ error: 'Elige un motivo de devolución' });
  if (motivo === 'otro' && !comentario)
    return res.status(400).json({ error: 'Cuéntanos qué pasó con tu pedido' });
  try {
    const rows = await query(
      'SELECT cliente_id, estado, TIMESTAMPDIFF(SECOND, entregado_at, NOW()) AS segundos FROM pedidos WHERE id = ?',
      [req.params.id]
    );
    if (!rows.length || rows[0].cliente_id !== req.user.id)
      return res.status(404).json({ error: 'Pedido no encontrado' });
    const pedido = rows[0];
    if (pedido.estado !== 'entregado')
      return res.status(400).json({ error: 'Solo se pueden devolver pedidos entregados' });
    if (pedido.segundos === null || pedido.segundos > MINUTOS_DEVOLUCION * 60)
      return res.status(400).json({ error: `El tiempo para devolver este pedido (${MINUTOS_DEVOLUCION} min) ya terminó` });
    const existe = await query('SELECT id FROM devoluciones WHERE pedido_id = ?', [req.params.id]);
    if (existe.length)
      return res.status(400).json({ error: 'Ya enviaste una solicitud de devolución para este pedido' });
    await query(
      'INSERT INTO devoluciones (pedido_id, motivo, comentario) VALUES (?,?,?)',
      [req.params.id, motivo, comentario]
    );
    res.json({ ok: true });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY')
      return res.status(400).json({ error: 'Ya enviaste una solicitud de devolución para este pedido' });
    errorServidor(res, err);
  }
});

// El negocio ve las devoluciones en sus pedidos (GET /api/pedidos/negocio trae devolucion_*).
// El negocio acepta o rechaza. Aceptar deja el pedido en 'devuelto'.
app.put('/api/devoluciones/:id', auth('negocio'), async (req, res) => {
  const { accion } = req.body;
  if (!['aceptar', 'rechazar'].includes(accion))
    return res.status(400).json({ error: 'Acción inválida' });
  const respuesta = textoOpcional(req.body.respuesta, 500);
  try {
    const rows = await query(
      'SELECT d.pedido_id, d.estado, p.negocio_id FROM devoluciones d JOIN pedidos p ON d.pedido_id = p.id WHERE d.id = ?',
      [req.params.id]
    );
    if (!rows.length || rows[0].negocio_id !== req.user.id)
      return res.status(404).json({ error: 'Devolución no encontrada' });
    const nuevoEstado = accion === 'aceptar' ? 'aceptada' : 'rechazada';
    // "AND estado = 'pendiente'" evita responder dos veces (p. ej. doble clic o dos pestañas)
    const r = await query(
      "UPDATE devoluciones SET estado = ?, respuesta = ?, respondida_at = NOW() WHERE id = ? AND estado = 'pendiente'",
      [nuevoEstado, respuesta, req.params.id]
    );
    if (!r.affectedRows)
      return res.status(400).json({ error: 'Esta devolución ya fue respondida' });
    if (accion === 'aceptar')
      await query("UPDATE pedidos SET estado = 'devuelto' WHERE id = ?", [rows[0].pedido_id]);
    res.json({ ok: true });
  } catch (err) { errorServidor(res, err); }
});

// ==================== ADMIN ====================

app.post('/api/admin/login', limitarLogin, async (req, res) => {
  const { usuario, password } = req.body;
  try {
    const rows = await query('SELECT * FROM admins WHERE usuario = ?', [usuario]);
    const ok = rows.length && await bcrypt.compare(String(password || ''), rows[0].password);
    if (!ok) {
      loginFallido(req);
      return res.status(400).json({ error: 'Usuario o contraseña incorrectos' });
    }
    loginExitoso(req);
    const token = firmarToken(rows[0].id, 'admin');
    res.json({ ok: true, token, id: rows[0].id, nombre: rows[0].nombre });
  } catch (err) { errorServidor(res, err); }
});

// Sin la columna password (antes se enviaban los hashes de contraseña de todos los negocios)
app.get('/api/admin/negocios', auth('admin'), async (req, res) => {
  try {
    const rows = await query('SELECT id, nombre, tipo, direccion, telefono, imagen, activo, created_at FROM negocios', []);
    res.json(rows);
  } catch (err) { errorServidor(res, err); }
});

app.put('/api/admin/negocios/:id', auth('admin'), async (req, res) => {
  const activo = Number(req.body.activo);
  if (![0, 1].includes(activo)) return res.status(400).json({ error: 'Valor de activo inválido' });
  try {
    await query('UPDATE negocios SET activo = ? WHERE id = ?', [activo, req.params.id]);
    res.json({ ok: true });
  } catch (err) { errorServidor(res, err); }
});

app.get('/api/admin/clientes', auth('admin'), async (req, res) => {
  try {
    const rows = await query('SELECT id, nombres, apellidos, telefono, created_at FROM clientes', []);
    res.json(rows);
  } catch (err) { errorServidor(res, err); }
});

app.get('/api/admin/pedidos', auth('admin'), async (req, res) => {
  try {
    const rows = await query(
      `SELECT p.*, c.nombres as cliente_nombre, n.nombre as negocio_nombre
       FROM pedidos p
       JOIN clientes c ON p.cliente_id = c.id
       JOIN negocios n ON p.negocio_id = n.id
       ORDER BY p.created_at DESC`, []
    );
    res.json(rows);
  } catch (err) { errorServidor(res, err); }
});

app.get('/api/banners', async (req, res) => {
  try {
    const rows = await query('SELECT * FROM banners WHERE activo = 1 ORDER BY orden ASC', []);
    res.json(rows);
  } catch (err) { errorServidor(res, err); }
});

app.post('/api/admin/banners', auth('admin'), upload.single('imagen'), async (req, res) => {
  const { titulo, negocio_id, orden } = req.body;
  if (!req.file) return res.status(400).json({ error: 'La imagen es requerida' });
  try {
    const imagen = await subirImagen(req.file);
    const result = await query(
      'INSERT INTO banners (titulo, imagen, negocio_id, orden) VALUES (?,?,?,?)',
      [titulo, imagen, negocio_id || null, Number(orden) || 0]
    );
    res.json({ ok: true, id: result.insertId });
  } catch (err) { errorServidor(res, err); }
});

app.delete('/api/admin/banners/:id', auth('admin'), async (req, res) => {
  try {
    await query('UPDATE banners SET activo = 0 WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { errorServidor(res, err); }
});

app.get('/api/admin/stats', auth('admin'), async (req, res) => {
  try {
    const clientes = await query('SELECT COUNT(*) as total FROM clientes', []);
    const negocios = await query('SELECT COUNT(*) as total FROM negocios', []);
    const pedidos = await query('SELECT COUNT(*) as total FROM pedidos', []);
    const ingresos = await query("SELECT SUM(total) as total FROM pedidos WHERE estado = 'entregado'", []);
    res.json({
      clientes: clientes[0].total,
      negocios: negocios[0].total,
      pedidos: pedidos[0].total,
      ingresos: ingresos[0].total || 0
    });
  } catch (err) { errorServidor(res, err); }
});

// ==================== MANEJO DE ERRORES ====================

// Errores de subida de imágenes, JSON mal formado, etc.
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE'
      ? `La imagen pesa más de ${MAX_IMAGEN_MB} MB`
      : 'Error al subir el archivo';
    return res.status(400).json({ error: msg });
  }
  if (err.message === 'TIPO_IMAGEN_INVALIDO')
    return res.status(400).json({ error: 'Solo se permiten imágenes JPG, PNG, WEBP o GIF' });
  if (err.type === 'entity.parse.failed')
    return res.status(400).json({ error: 'Datos inválidos' });
  errorServidor(res, err);
});

// ==================== INICIAR SERVIDOR ====================
app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 DriverGo servidor corriendo en puerto ${PORT}`);
});
