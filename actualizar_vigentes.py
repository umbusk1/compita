"""
COMPITA - Actualizar licitaciones vigentes (nov 2026)
=====================================================
El robot diario guarda cada licitación solo el día en que se publica. Si después
la entidad modifica el cronograma (prórroga, enmienda) o la cancela, Compita
se quedaba con la fecha vieja.

Este script revisa en el portal SECP:
  A. Primero, las licitaciones que algún cliente tiene en su tablero y que siguen
     vigentes (o cerraron hace poco).
  B. Después (dic 2026), TODAS las demás licitaciones competitivas abiertas que
     cierran en los próximos días (por defecto 10), con las licitaciones públicas
     (LPN, LPI, LPA) al frente de la fila y luego CP/SO/SI y al final las CM.
     Con un límite de cantidad y de tiempo para no pasar los 40 minutos de GitHub.
Y en ambos casos:
  1. Actualiza la fecha de cierre y el estado en `licitaciones` y `resultados`.
  2. Anota en `licitaciones.verificado_en` la última vez que se confirmó en el portal.
  3. Avisa por correo a cada empresa afectada (solo si la licitación está en su
     tablero) cuando cambia una fecha de cierre o una licitación se cancela o suspende.

Se ejecuta desde GitHub Actions (.github/workflows/actualizar-vigentes.yml).
"""

import os
import time
from datetime import datetime
from zoneinfo import ZoneInfo

import psycopg2
import requests
from playwright.sync_api import sync_playwright

PORTAL_URL = "https://comunidad.comprasdominicana.gob.do/Public/Tendering/ContractNoticeManagement/Index"
DATABASE_URL = os.getenv('DATABASE_URL')
RESEND_API_KEY = os.getenv('RESEND_API_KEY')
SITE_URL = os.getenv('SITE_URL', 'https://compita.do')
FROM_EMAIL = 'Compita Alertas <alertas@compita.umbusk.com>'
ZONA_RD = ZoneInfo('America/Santo_Domingo')

# Estados del portal que significan que la licitación ya no admite ofertas
ESTADOS_CANCELADA = {'Canceled', 'Proceso cancelado', 'Suspended', 'Suspendido'}
# Estados que ya no admiten ofertas por otra razón (no vale la pena revisarlas)
ESTADOS_CERRADOS = ['Awarded', 'NonAwarded', 'Proceso desierto', 'Proceso adjudicado y celebrado',
                    'Canceled', 'Proceso cancelado', 'Suspended', 'Suspendido']
MAX_LICITACIONES = 250          # tableros de clientes (igual que antes)

# --- Revisión de las demás abiertas (dic 2026) ---
MODALIDADES_COMPETITIVAS = ('CM', 'CP', 'LPN', 'LPI', 'LPA', 'SI', 'SO')
DIAS_ADELANTE = int(os.getenv('DIAS_ADELANTE', '10'))        # cierran en los próximos N días
MAX_EXTRAS = int(os.getenv('MAX_EXTRAS', '400'))             # tope de licitaciones extra por corrida
TIEMPO_MAX_SEG = int(os.getenv('TIEMPO_MAX_SEG', str(30 * 60)))  # no empezar extras pasados 30 min
REGEX_MODALIDAD = r"-([A-Z]+)-[0-9]{4}-[0-9]+\s*$"


def convertir_fecha(texto):
    texto = (texto or '').replace(' (UTC -4 hours)', '').replace(' (UTC -4 horas)', '').strip()
    for fmt in ('%d/%m/%Y %H:%M', '%d/%m/%Y %H:%M:%S', '%d/%m/%Y'):
        try:
            return datetime.strptime(texto, fmt).replace(tzinfo=ZONA_RD)
        except ValueError:
            continue
    return None


def conectar():
    """Abre una conexión nueva a la base de datos (con señales de vida para que no se corte)."""
    return psycopg2.connect(DATABASE_URL, keepalives=1, keepalives_idle=30,
                            keepalives_interval=10, keepalives_count=5)


def guardar_cambio(lic_id, fecha_nueva, estado_nuevo, cambio_fecha):
    """Guarda un cambio con una conexión propia, que se cierra al terminar."""
    conn = conectar()
    try:
        cur = conn.cursor()
        cur.execute("""
            UPDATE licitaciones
            SET fecha_presentacion = COALESCE(%s, fecha_presentacion), estado = %s, actualizado_en = NOW()
            WHERE id = %s
        """, (fecha_nueva, estado_nuevo, lic_id))
        if cambio_fecha:
            cur.execute("UPDATE resultados SET fecha_presentacion = %s WHERE licitacion_id = %s",
                        (fecha_nueva.astimezone(ZONA_RD).date(), lic_id))
        conn.commit()
        cur.close()
    finally:
        conn.close()


def licitaciones_a_revisar(cur):
    """Licitaciones en algún tablero (no descartadas), vigentes o cerradas hace menos de 15 días."""
    cur.execute("""
        SELECT DISTINCT l.id, l.referencia, l.fecha_presentacion, l.estado
        FROM licitaciones l
        JOIN resultados r ON r.licitacion_id = l.id
        WHERE (r.descartada IS NULL OR r.descartada = FALSE)
          AND l.fecha_presentacion > NOW() - INTERVAL '15 days'
          AND COALESCE(l.estado, '') NOT IN ('Awarded', 'Proceso adjudicado y celebrado')
        ORDER BY l.fecha_presentacion ASC
        LIMIT %s
    """, (MAX_LICITACIONES,))
    return cur.fetchall()


def asegurar_columna_verificado():
    """Crea (una sola vez) la columna `verificado_en`: cuándo se confirmó por última vez la
    licitación en el portal. Si la base no lo permite, el robot sigue sin esa columna."""
    try:
        conn = conectar()
        cur = conn.cursor()
        cur.execute("ALTER TABLE licitaciones ADD COLUMN IF NOT EXISTS verificado_en TIMESTAMPTZ")
        conn.commit()
        cur.close()
        conn.close()
        return True
    except Exception as e:
        print(f'   ⚠️  No se pudo preparar la columna verificado_en ({e}); se sigue sin ella')
        return False


def marcar_verificadas(ids):
    """Anota que estas licitaciones se confirmaron ahora en el portal (no toca actualizado_en)."""
    if not ids:
        return
    try:
        conn = conectar()
        cur = conn.cursor()
        cur.execute("UPDATE licitaciones SET verificado_en = NOW() WHERE id = ANY(%s)", (list(ids),))
        conn.commit()
        cur.close()
        conn.close()
    except Exception as e:
        print(f'   ⚠️  No se pudo anotar verificado_en ({e})')


def licitaciones_abiertas_proximas(cur, ya_incluidas):
    """Las demás licitaciones competitivas abiertas que cierran en los próximos DIAS_ADELANTE días
    (y las que cerraron ayer, por si el portal las prorrogó). Orden: primero LPN, LPI y LPA
    (las grandes); luego CP, SO y SI; al final las CM. Dentro de cada grupo, las que cierran antes."""
    cur.execute(f"""
        SELECT l.id, l.referencia, l.fecha_presentacion, l.estado
        FROM licitaciones l
        WHERE l.fecha_presentacion >= NOW() - INTERVAL '1 day'
          AND l.fecha_presentacion <  NOW() + %s * INTERVAL '1 day'
          AND COALESCE(l.estado, '') <> ALL(%s)
          AND substring(upper(l.referencia) from %s) = ANY(%s)
        ORDER BY CASE substring(upper(l.referencia) from %s)
                   WHEN 'LPN' THEN 0 WHEN 'LPI' THEN 0 WHEN 'LPA' THEN 0
                   WHEN 'CP' THEN 1 WHEN 'SO' THEN 1 WHEN 'SI' THEN 1
                   ELSE 2 END,
                 l.fecha_presentacion ASC
        LIMIT %s
    """, (DIAS_ADELANTE, ESTADOS_CERRADOS, REGEX_MODALIDAD, list(MODALIDADES_COMPETITIVAS),
          REGEX_MODALIDAD, MAX_EXTRAS + len(ya_incluidas)))
    filas = [f for f in cur.fetchall() if f[0] not in ya_incluidas]
    return filas[:MAX_EXTRAS]


def modalidad_de(referencia):
    """Devuelve LPN, CM, CP... a partir de la referencia (por ejemplo MINERD-CCC-LPN-2026-0012)."""
    import re
    m = re.search(REGEX_MODALIDAD, (referencia or '').upper())
    return m.group(1) if m else '?'


def buscar_en_portal(page, referencia):
    """Busca una referencia en el portal y devuelve (fecha_cierre, estado) o None."""
    page.fill('#txtAllWords2Search', referencia)
    page.click('#btnGoButton')
    for _ in range(20):  # hasta ~10 segundos
        time.sleep(0.5)
        for fila in page.query_selector_all('table tbody tr'):
            celdas = fila.query_selector_all('td')
            if len(celdas) < 10:
                continue
            textos = [c.inner_text().strip() for c in celdas]
            for i, t in enumerate(textos):
                # Estructura verificada en el portal: ref, desc, -, publicación, cierre, monto, estado
                if t == referencia and i + 6 < len(textos):
                    return convertir_fecha(textos[i + 4]), textos[i + 6]
    return None


def enviar_avisos(cur, cambios):
    """Un correo por empresa con los cambios de las licitaciones de su tablero."""
    if not cambios or not RESEND_API_KEY:
        return 0
    ids = [c['id'] for c in cambios]
    por_id = {c['id']: c for c in cambios}
    cur.execute("""
        SELECT DISTINCT e.id, e.nombre, u.email, r.licitacion_id
        FROM resultados r
        JOIN empresas e ON e.id = r.empresa_id
        JOIN usuarios u ON u.empresa_id = e.id
        WHERE r.licitacion_id = ANY(%s)
          AND (r.descartada IS NULL OR r.descartada = FALSE)
          AND r.relevancia IN ('ALTA', 'MEDIA')
          AND u.activo = TRUE AND e.activo = TRUE
    """, (ids,))
    empresas = {}
    for emp_id, nombre, email, lic_id in cur.fetchall():
        empresas.setdefault((emp_id, nombre, email), []).append(por_id[lic_id])

    enviados = 0
    for (emp_id, nombre, email), lista in empresas.items():
        filas = ''
        for c in lista:
            if c['cancelada']:
                detalle = f"<strong style='color:#B91C1C;'>{c['estado_nuevo']}</strong> en el portal."
            else:
                detalle = (f"Nuevo cierre: <strong>{c['nueva'].strftime('%d/%m/%Y %I:%M %p')}</strong> "
                           f"(antes: {c['vieja'].astimezone(ZONA_RD).strftime('%d/%m/%Y %I:%M %p') if c['vieja'] else 'sin fecha'}).")
            filas += (f"<div style='border:1px solid #E5E7EB;border-radius:8px;padding:12px;margin:10px 0;'>"
                      f"<p style='margin:0;font-weight:bold;'>{c['referencia']}</p>"
                      f"<p style='margin:6px 0 0 0;color:#374151;'>{detalle}</p></div>")
        html = (f"<div style='font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;'>"
                f"<h2 style='color:#4F46E5;'>📅 Cambios en licitaciones de tu tablero</h2>"
                f"<p>Hola, el portal de compras publicó cambios en {len(lista)} licitación(es) que sigues en Compita:</p>"
                f"{filas}"
                f"<a href='{SITE_URL}/oportunidades.html' style='display:inline-block;background:#4F46E5;color:white;"
                f"padding:12px 24px;text-decoration:none;border-radius:6px;margin-top:10px;font-weight:bold;'>Ver mi tablero →</a>"
                f"<p style='margin-top:24px;font-size:11px;color:#9CA3AF;'>Compita revisa cada día en el portal SECP las licitaciones de tu tablero.</p></div>")
        try:
            r = requests.post('https://api.resend.com/emails',
                              headers={'Authorization': f'Bearer {RESEND_API_KEY}', 'Content-Type': 'application/json'},
                              json={'from': FROM_EMAIL, 'to': [email],
                                    'subject': f'📅 Cambió el cronograma de {len(lista)} licitación(es) de {nombre}',
                                    'html': html}, timeout=20)
            if r.status_code in (200, 201):
                enviados += 1
                print(f"   ✉️  Aviso enviado a {nombre} ({email})")
            else:
                print(f"   ⚠️  Error enviando a {email}: {r.status_code} {r.text[:120]}")
        except Exception as e:
            print(f"   ⚠️  Excepción enviando a {email}: {e}")
    return enviados


def abrir_portal(page, intentos=3, pausa=60):
    """Abre el portal y espera el cuadro de búsqueda. Si el portal está lento o caído,
    reintenta unas veces con una pausa antes de rendirse (falla el último intento)."""
    for n in range(1, intentos + 1):
        try:
            page.goto(PORTAL_URL, timeout=60000)
            page.wait_for_selector('#txtAllWords2Search', timeout=30000)
            return
        except Exception as e:
            if n == intentos:
                raise
            print(f'   ⚠️  El portal no cargó (intento {n} de {intentos}): {str(e).splitlines()[0]}. '
                  f'Se reintenta en {pausa} s')
            time.sleep(pausa)


def main():
    print('🔄 COMPITA - Actualizar licitaciones vigentes')
    inicio = time.monotonic()
    hay_verificado = asegurar_columna_verificado()
    # La conexión a la base de datos se usa y se cierra enseguida: mientras el robot
    # espera al portal (varios minutos) una conexión abierta se corta sola.
    conn = conectar()
    cur = conn.cursor()
    tablero = licitaciones_a_revisar(cur)
    try:
        extras = licitaciones_abiertas_proximas(cur, {t[0] for t in tablero})
    except Exception as e:
        # Si la consulta extra falla, el robot sigue haciendo lo de siempre
        print(f'   ⚠️  No se pudo armar la lista de abiertas próximas ({e}); solo se revisan los tableros')
        extras = []
    cur.close()
    conn.close()
    por_modalidad = {}
    for e in extras:
        m = modalidad_de(e[1])
        por_modalidad[m] = por_modalidad.get(m, 0) + 1
    print(f'📋 Licitaciones de tableros a revisar: {len(tablero)}')
    print(f'📋 Otras abiertas que cierran en {DIAS_ADELANTE} días: {len(extras)} {por_modalidad}')
    pendientes = [(*t, False) for t in tablero] + [(*e, True) for e in extras]
    if not pendientes:
        return

    cambios, revisadas, no_encontradas = [], 0, 0
    verificadas, extras_revisadas, extras_omitidas = [], 0, 0
    cambios_extra = []  # cambios en licitaciones que nadie tiene en su tablero (solo para el registro)
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page()
        page.set_default_timeout(30000)
        abrir_portal(page)

        for lic_id, referencia, fecha_vieja, estado_viejo, es_extra in pendientes:
            if es_extra and time.monotonic() - inicio > TIEMPO_MAX_SEG:
                extras_omitidas += 1  # se acabó el tiempo; las que faltan van en la próxima corrida
                continue
            try:
                encontrado = buscar_en_portal(page, referencia)
            except Exception as e:
                print(f'   ⚠️  {referencia}: error buscando ({e}); se recarga el portal')
                try:
                    page.goto(PORTAL_URL, timeout=60000)
                    page.wait_for_selector('#txtAllWords2Search', timeout=30000)
                except Exception:
                    pass
                continue
            if not encontrado:
                no_encontradas += 1
                continue
            revisadas += 1
            if es_extra:
                extras_revisadas += 1
            fecha_nueva, estado_nuevo = encontrado
            verificadas.append(lic_id)
            if hay_verificado and len(verificadas) >= 50:
                marcar_verificadas(verificadas)
                verificadas = []

            cambio_fecha = bool(fecha_nueva and fecha_vieja and fecha_nueva != fecha_vieja)
            cambio_estado = bool(estado_nuevo and estado_nuevo != estado_viejo)
            if not (cambio_fecha or cambio_estado):
                continue

            try:
                guardar_cambio(lic_id, fecha_nueva, estado_nuevo, cambio_fecha)
            except Exception as e:
                print(f'   ⚠️  {referencia}: no se pudo guardar el cambio ({e}); se sigue con la próxima')
                continue

            cancelada = estado_nuevo in ESTADOS_CANCELADA and estado_viejo not in ESTADOS_CANCELADA
            print(f"   ✏️  {referencia}{' (fuera de tableros)' if es_extra else ''}: "
                  + (f"cierre {fecha_vieja} → {fecha_nueva} " if cambio_fecha else '')
                  + (f"estado {estado_viejo} → {estado_nuevo}" if cambio_estado else ''))
            # Solo se avisa de lo que todavía importa: cierres que aún no pasan
            ahora = datetime.now(ZONA_RD)
            cierre_ref = fecha_nueva or fecha_vieja
            vigente = bool(cierre_ref and cierre_ref > ahora)
            if vigente and (cambio_fecha or cancelada):
                cambio = {'id': lic_id, 'referencia': referencia, 'vieja': fecha_vieja,
                          'nueva': fecha_nueva, 'estado_nuevo': estado_nuevo, 'cancelada': cancelada}
                (cambios_extra if es_extra else cambios).append(cambio)
        browser.close()

    if hay_verificado:
        marcar_verificadas(verificadas)

    conn = conectar()
    cur = conn.cursor()
    enviados = enviar_avisos(cur, cambios)
    cur.close()
    conn.close()
    minutos = (time.monotonic() - inicio) / 60
    print(f'\n✅ Revisadas: {revisadas} (de ellas {extras_revisadas} fuera de tableros) | '
          f'No encontradas: {no_encontradas} | Cambios de fecha o cancelaciones en tableros: {len(cambios)} | '
          f'Cambios fuera de tableros: {len(cambios_extra)} | Avisos enviados: {enviados} | '
          f'Omitidas por tiempo: {extras_omitidas} | Duración: {minutos:.1f} min')


if __name__ == '__main__':
    main()
