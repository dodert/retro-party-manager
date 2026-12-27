# Retro Party Manager

Web para apuntar puntuaciones y ver rankings en retro gaming parties. Está pensada para el móvil.

- **Admin** (`/admin`, con usuario y contraseña): crea parties, participantes y juegos, reparte los accesos y corrige resultados.
- **Participantes**: entran con un enlace personal o un código, sin contraseña. Apuntan resultados, con foto si quieren, y ven los rankings.

## Instalar en Unraid

La imagen se publica en `ghcr.io/dodert/retro-party-manager:latest` cada vez que cambia `main`.

1. **Da acceso a la imagen.** Si el paquete es privado, crea en GitHub un [token clásico con permiso `read:packages`](https://github.com/settings/tokens/new?scopes=read:packages) y ejecuta esto en la terminal de Unraid. Te pedirá el token como contraseña.
   ```sh
   docker login ghcr.io -u dodert
   ```
2. **Copia la plantilla** [`unraid/retro-party-manager.xml`](unraid/retro-party-manager.xml) a `/boot/config/plugins/dockerMan/templates-user/my-retro-party-manager.xml`.
3. En Unraid, ve a **Docker > Add Container**, elige la plantilla `retro-party-manager` y rellena la contraseña de admin y la dirección pública.
4. **Apunta tu dominio** al puerto del contenedor con tu proxy inverso y activa HTTPS. El proxy debe conservar la cabecera `Host` y enviar `X-Forwarded-For` y `X-Forwarded-Proto`, y admitir subidas de 20 MB.
5. Abre `https://tu-dominio/admin`.

Con Docker Compose: copia `.env.example` a `.env`, rellénalo y ejecuta `docker compose up -d`.

### Variables

| Variable | Obligatoria | Para qué sirve |
| --- | --- | --- |
| `ADMIN_USER` | Sí | Usuario del admin. |
| `ADMIN_PASSWORD` | Sí | Contraseña del admin, de 10 caracteres o más. Al cambiarla y reiniciar se cierran las sesiones del admin. |
| `BASE_URL` | Recomendada | Dirección pública que llevan los enlaces. Sin ella se usa la dirección con la que abres el admin. |
| `TRUST_PROXY` | No (1) | Número de proxies inversos delante. Pon 0 si no hay ninguno. |
| `TZ` | No | Zona horaria de las fechas. Unraid la pone sola. |
| `PUID`, `PGID` | No (99, 100) | Dueño de los datos. |

### Copia de seguridad

Todo está en la carpeta de datos: `party.db*` y `photos/`. Para el contenedor antes de copiarla.

## Cómo se calculan los rankings

- **Por puntos:** cuenta la puntuación más alta de cada jugador.
- **Por posición:** cuenta el mejor puesto de cada jugador entre todas sus partidas.
- **General:** cada juego aporta `100 × (participantes − puesto + 1) / participantes`. No jugar aporta 0 y los empatados reciben lo mismo. La fórmula está en `overallPoints`, en [`src/ranking.js`](src/ranking.js).
- **Conflicto:** dos jugadores con el mismo puesto en la misma partida. Lo ven ellos y el admin hasta que se corrige.

## Desarrollo

Necesita Node 22 o posterior.

```sh
npm install
cp .env.example .env   # rellena ADMIN_PASSWORD y pon TRUST_PROXY=0
npm run dev
npm test
```
