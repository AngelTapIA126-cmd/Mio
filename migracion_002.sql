-- ============================================================
-- Migración 002: devoluciones de pedidos
-- ------------------------------------------------------------
-- - pedidos.entregado_at: hora exacta de entrega (para el límite
--   de 20 minutos para pedir devolución)
-- - Tabla devoluciones: una solicitud por pedido, la responde el negocio
-- - Nuevo estado de pedido 'devuelto' (pedidos.estado es VARCHAR,
--   no requiere cambio de columna)
--
-- No borra datos. Uso: mysql -u root drivergo < migracion_002.sql
-- ============================================================

USE drivergo;

-- 1) Hora de entrega
ALTER TABLE pedidos ADD COLUMN entregado_at DATETIME NULL AFTER repartidor_asignado_at;

-- Pedidos ya entregados: se usa su última actualización como aproximación
UPDATE pedidos SET entregado_at = updated_at WHERE estado = 'entregado';

-- 2) Solicitudes de devolución
CREATE TABLE IF NOT EXISTS devoluciones (
  id INT AUTO_INCREMENT PRIMARY KEY,
  pedido_id INT NOT NULL UNIQUE,
  -- incompleto | mal_estado | equivocado | otro
  motivo VARCHAR(30) NOT NULL,
  comentario VARCHAR(500) NULL,
  estado ENUM('pendiente','aceptada','rechazada') NOT NULL DEFAULT 'pendiente',
  respuesta VARCHAR(500) NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  respondida_at DATETIME NULL,
  FOREIGN KEY (pedido_id) REFERENCES pedidos(id)
) ENGINE=InnoDB;
