# agentic-preflight

[English](README.md) | **Español**

Controles de calidad locales para agentes de programación con IA, disponibles
tanto mediante una CLI como a través de un servidor MCP.

`agentic-preflight` permite al responsable de un proyecto definir exactamente
qué pruebas, compilaciones, análisis estáticos y comprobaciones de formato puede
ejecutar un agente. Los agentes seleccionan las comprobaciones por nombre y
nunca proporcionan comandos de shell arbitrarios.

## Motivación

El desarrollo asistido por IA es más rápido cuando los resultados llegan antes
de abrir una pull request, pero la velocidad no debería exigir que se omitan
controles de calidad deterministas. Este proyecto permite a los agentes
descubrir y ejecutar las comprobaciones existentes de un proyecto, mientras la
selección de comandos permanece bajo el control del repositorio.

## Características

- CLI para inicializar, ejecutar y consultar las comprobaciones del proyecto.
- Herramientas MCP para ejecutar comprobaciones, leer informes y consultar los lenguajes de ArchSentinel.
- Lista de ejecutables permitidos, tiempos de espera limitados y sin
  interpolación de shell.
- Informes JSON persistentes para su revisión por agentes y personas.
- Configuración inicial automática para proyectos Maven, npm, pnpm y Yarn.
- Skills reutilizables para generar pruebas, revisar código y comprobar pull
  requests.
- Ejemplo completo con Spring Boot.

## Requisitos

- Node.js 20 o posterior.
- Las herramientas de compilación requeridas por las comprobaciones configuradas.

## Inicio rápido

```bash
npm install --save-dev agentic-preflight
npx agentic-preflight init
npx agentic-preflight check
```

Hasta que el paquete esté publicado, clona el repositorio y utiliza la
compilación local:

```bash
npm install
npm run build
node dist/cli.js --help
```

## Configuración

`agentic-preflight init` crea `agentic-preflight.json` en el proyecto actual.
Una configuración para Maven puede tener este aspecto:

En proyectos Node.js, la inicialización detecta los scripts de pruebas, lint,
tipos, build, formato, integración y end-to-end cuando están presentes.

```json
{
  "version": 1,
  "checks": {
    "test": {
      "command": "./mvnw",
      "args": ["test"],
      "description": "Run unit and integration tests",
      "timeoutMs": 300000
    },
    "quality": {
      "command": "./mvnw",
      "args": ["verify", "-Pquality"],
      "description": "Run static analysis and quality rules"
    }
  },
  "security": {
    "allowedExecutables": ["./mvnw"],
    "maxTimeoutMs": 300000
  }
}
```

Los comandos se ejecutan directamente, sin un shell. Por diseño, no se admiten
funciones como tuberías, redirecciones, sustitución de comandos o `sh -c`.
Las comprobaciones reciben `CI=true` por defecto para evitar preguntas
interactivas; se conserva cualquier valor existente de la variable `CI`.

## CLI

```text
agentic-preflight init               Crea una configuración inicial
agentic-preflight check              Ejecuta todas las comprobaciones configuradas
agentic-preflight check test quality Ejecuta en orden las comprobaciones seleccionadas
agentic-preflight test               Ejecuta la comprobación llamada "test"
agentic-preflight report             Muestra el último informe guardado
agentic-preflight mcp                Inicia el servidor MCP mediante stdio
```

Define `AGENTIC_PREFLIGHT_ROOT` cuando el cliente MCP inicie el servidor desde
un directorio diferente.

## Servidor MCP

Configura solo Preflight en el cliente MCP. En un clon de esta revisión,
ejecuta `npm ci` y apunta el cliente a la CLI compilada:

```json
{
  "mcpServers": {
    "agentic-preflight": {
      "command": "/ruta/absoluta/a/node",
      "args": ["/ruta/absoluta/a/agentic-preflight/dist/cli.js", "mcp"],
      "env": {
        "AGENTIC_PREFLIGHT_ROOT": "/absolute/path/to/project"
      }
    }
  }
}
```

Preflight inicia ArchSentinel según la configuración del proyecto que se
muestra a continuación. El cliente no necesita una entrada para ArchSentinel.

### Herramientas

| Herramienta | Propósito |
| --- | --- |
| `list_checks` | Enumera las comprobaciones que puede ejecutar un agente. |
| `run_check` | Ejecuta una comprobación por su nombre y guarda el informe. |
| `run_preflight` | Ejecuta todas las comprobaciones o un subconjunto seleccionado. |
| `latest_report` | Lee el informe persistente más reciente. |
| `archsentinel_list_languages` | Enumera los identificadores de lenguaje anunciados por el servidor MCP de ArchSentinel configurado. |
| `archsentinel_check` | Diagnostica la arquitectura del proyecto configurado sin ejecutar preflight ni guardar un informe. |
| `archsentinel_init` | Crea `architecture.yaml` con los valores por defecto de ArchSentinel sin sobrescribir un archivo existente. |

`archsentinel_list_languages` recibe `{}` y devuelve `{ "languages": [...] }`
como contenido estructurado, sin analizar el proyecto. Las herramientas de
ArchSentinel requieren un `agentic-preflight.json` versión 2 y un servidor stdio
de ArchSentinel compilado. Para probarlas en un proyecto aparte, usa esta
configuración con tus propias rutas absolutas (`node.exe` nativo en Windows).
El check también necesita el `architecture.yaml` del proyecto.

```json
{
  "version": 2,
  "checks": {},
  "architecture": {
    "command": "/ruta/absoluta/a/node",
    "args": ["/ruta/absoluta/a/ArchSentinel/dist/mcp.js"],
    "language": "typescript"
  },
  "security": {
    "allowedExecutables": ["/ruta/absoluta/a/node"],
    "maxTimeoutMs": 30000
  }
}
```

Llama a `archsentinel_check` con `{}` para un análisis estático completo en el
lenguaje configurado, o usa `language` para elegir un lenguaje anunciado.
`changed: true` selecciona los cambios de la copia de trabajo de Git; indicar
una referencia Git en `base` también activa el análisis de cambios. Las
opciones Git requieren soporte del servidor. `semantic: true` requiere, además
del soporte del servidor, `architecture.allowSemantic: true` en la configuración
de confianza del proyecto (desactivado por defecto). La revisión semántica puede
enviar código fuente al proveedor configurado.

| Build MCP de ArchSentinel | Análisis estático completo | Opciones Git y semánticas en el check directo |
| --- | --- | --- |
| `0.3.0` en `ba2d2d9` | Referencia fijada para la integración MCP real en CI | No admitidas |
| `0.4.0` en `5754ac9` | Integración MCP real verificada localmente | Git: `changed` y `base`. Semántica: `semantic: true` con permiso del operador y proveedor configurado |

Usa `archsentinel_list_languages` para consultar los lenguajes anunciados por
tu build. El gate combinado siempre ejecuta un análisis estático completo,
aunque el servidor admita alcance Git o revisión semántica.

Lee `structuredContent.status`: `PASS` y `FAIL` son análisis completados y ambos
llevan `isError: false`. Los fallos técnicos llevan `isError: true` y devuelven
`status: "ERROR"` con un diagnóstico normalizado si ya se eligió el lenguaje.
Llama a `archsentinel_init` con `{}` para crear `architecture.yaml` solo si no
existe. Devuelve `{ "result": "created" }` o `{ "result": "already-exists" }`
como contenido estructurado y no ejecuta ningún check. Si vence el plazo de
la inicialización, comprueba el archivo antes de volver a llamar: la escritura
puede haber terminado aunque no se haya recibido la respuesta.

Ninguna de estas herramientas admite cambiar la raíz ni los parámetros de
arranque, ni crea o reemplaza el informe guardado. En proyectos versión 1,
indican que no se ha configurado la arquitectura nativa sin iniciar ArchSentinel.

### Ejecutar el preflight conjunto por MCP

Con la versión 2, `list_checks` incluye una entrada con `name: "architecture"`
y `kind: "architecture"`, sin `command` ni `args`. `run_preflight` sin selección
o con `{ "checks": [] }` ejecuta todos los comandos configurados y luego un único
análisis estático completo de arquitectura. Una selección explícita ejecuta
solo esos checks: `run_check({ "name": "architecture" })` ejecuta solo
arquitectura, y seleccionar solo comandos registra `NOT_SELECTED`.

`run_check` y `run_preflight` devuelven el resultado guardado en
`structuredContent.report`. Usa `report.passed` para el resultado global y
`report.architecture.status` para distinguir un `FAIL` arquitectónico de un
`ERROR` técnico. Ambos hacen fallar el conjunto y devuelven `isError: true`.
`latest_report` lee el último informe guardado v1 o v2 sin consultar la
configuración actual. Leer un informe fallido válido es una llamada correcta.
Las herramientas independientes de ArchSentinel dejan ese informe intacto.

## Arquitectura nativa en la CLI

Con la configuración versión 2 de arriba, `agentic-preflight check` ejecuta
los comandos configurados y después un único análisis estático completo de
arquitectura. Para migrar desde la versión 1, conserva los demás checks y
retira cualquier comando antiguo que ejecute ArchSentinel antes de activar
el bloque nativo `architecture`. La CLI rechaza una configuración versión 2
que tenga el bloque nativo y también un comando llamado `architecture`.

Usa `agentic-preflight check architecture` para ejecutar solo arquitectura, o
`agentic-preflight check test architecture` para ejecutar ambas comprobaciones.
`check test` y `test` ejecutan solo el comando `test`, si está configurado, y
registran arquitectura como `NOT_SELECTED`. Un `FAIL` o `ERROR` técnico de
arquitectura hace que `check` termine con `1` y conserva los resultados de
los comandos en el nuevo informe.

La CLI guarda `.agentic-preflight/latest-report.json` con la versión de la
configuración. La versión 2 incluye una sección `architecture` separada.
`agentic-preflight report` lee la versión guardada sin consultar la
configuración actual ni reescribir el archivo. Termina con `0` si el informe
es válido, aunque la ejecución haya fallado, y con `1` si el informe es inválido
o corresponde a una versión no admitida.

## Skills

El directorio `skills` contiene flujos de trabajo independientes del proveedor:

- `generate-tests` crea pruebas específicas y las verifica.
- `review-changes` revisa un diff y ejecuta controles deterministas.
- `preflight-pr` confirma que los cambios están listos antes de abrir una pull
  request.

Copia o referencia estas skills desde la configuración del agente que utilice
tu proyecto. Solo dependen de las herramientas MCP documentadas anteriormente.

## Ejemplo con Spring Boot

```bash
npm run build
AGENTIC_PREFLIGHT_ROOT="$PWD/examples/spring-boot-demo" \
  node dist/cli.js check
```

El ejemplo muestra comprobaciones de pruebas y empaquetado con Maven sin
necesidad de utilizar código privado de una aplicación.

## Fixture de arquitectura TypeScript

`examples/archsentinel-demo` contiene un caso de uso mínimo de pedidos. La capa
de aplicación depende de dominio; dominio no admite dependencias de otras
capas. El contrato `architecture.yaml` declara esas fronteras y límites de calidad.

Prepara el ejemplo con Node.js 20 o posterior, Git y pnpm 10.27.0 disponibles.
Clonar ArchSentinel requiere acceso al repositorio y credenciales SSH de GitHub operativas.
Desde la raíz de preflight, elige un destino absoluto nuevo fuera de este clon,
cuyo directorio padre ya exista (shell POSIX):

```bash
npm ci
npm run build

export ARCHSENTINEL_ROOT="/absolute/path/to/new/ArchSentinel-f1"
git clone --no-checkout git@github.com:Snake12Doc/ArchSentinel.git "$ARCHSENTINEL_ROOT"
git -C "$ARCHSENTINEL_ROOT" checkout --detach ba2d2d92d45c69cbedb780b7faecf35c26a8ebf9
pnpm --dir "$ARCHSENTINEL_ROOT" install --frozen-lockfile
pnpm --dir "$ARCHSENTINEL_ROOT" build
export ARCHSENTINEL_CLI="$ARCHSENTINEL_ROOT/dist/cli.js"
```

Así se fija ArchSentinel 0.3.0 por commit y se compila por separado, conservando
cualquier trabajo existente en ArchSentinel. Provisiona pnpm antes de empezar;
Node.js no siempre incluye Corepack. Solo la preparación necesita descargas.

Para comprobar arquitectura directamente, ejecuta desde
`examples/archsentinel-demo` usando la ruta absoluta exportada:

```bash
node "$ARCHSENTINEL_CLI" check --language typescript --format json
```

El fixture válido produce `status: "PASS"` sin hallazgos. La comprobación se
ejecuta directamente con ArchSentinel y dependencias ya instaladas. Para comprobar
los tipos del fixture desde la raíz de preflight después de `npm ci`:

```bash
node node_modules/typescript/bin/tsc --project examples/archsentinel-demo/tsconfig.json
```

El fixture también define los checks `test`, `typecheck` y `architecture` de
preflight. Después de instalar las dependencias de la raíz y compilar preflight,
ejecuta los tres desde la raíz del repositorio (shell POSIX):

```bash
AGENTIC_PREFLIGHT_ROOT="$PWD/examples/archsentinel-demo" \
  node dist/cli.js check
```

`ARCHSENTINEL_CLI` la lee el script auxiliar del ejemplo; preflight no interpola
esa variable. Debe apuntar a la CLI compilada por separado indicada arriba. El
script invoca Node sin shell y conserva el código de salida de la CLI de
arquitectura. La configuración no contiene rutas personales y utiliza las
dependencias TypeScript/tsx de la raíz: el ejemplo se ejecuta dentro de este clon.
No se descargan paquetes durante los checks. El informe se guarda en
`.agentic-preflight/latest-report.json` dentro del ejemplo.

### Resultados e informes

La CLI tiene dos niveles de códigos de salida: `check` de preflight devuelve `0`
si todos los checks seleccionados pasan y `1` en caso contrario; cada entrada de
`results[]` conserva el `exitCode` del proceso externo. Estos resultados se han
verificado con el ejemplo y la CLI de ArchSentinel fijada arriba:

| Escenario | `status` del check | `exitCode` del proceso | Ubicación del diagnóstico | Exit de `check` de preflight | Último informe |
| --- | --- | --- | --- | --- | --- |
| Arquitectura válida | `passed` | `0` | stdout del check: JSON `PASS` | `0` | Nuevo, `passed: true` |
| Dependencia entre capas prohibida | `failed` | `1` | stdout del check: JSON `FAIL` con `HEX-001` | `1` | Nuevo, `passed: false` |
| Contrato de arquitectura inválido | `failed` | `2` | stderr del check: JSON `ERROR` de tipo `configuration` | `1` | Nuevo, `passed: false` |
| Ejecutable no arranca, sin informe previo | Sin resultado nuevo | — | stderr de la CLI preflight: `Unable to run … ENOENT` | `1` | Ausente |
| Ejecutable no arranca, con informe previo | Sin resultado nuevo | — | stderr de la CLI preflight: `Unable to run … ENOENT` | `1` | Se conserva el anterior |
| Timeout del check externo | `timed_out` | `null` en la captura POSIX | Salida parcial en stdout/stderr del check | `1` | Nuevo, `passed: false` |

Aquí, stdout/stderr del check son las cadenas guardadas en el informe, no los
streams de la propia CLI de preflight. Preflight escribe resúmenes legibles en su
stdout y, para un check no aprobado, muestra además su stderr o, si está vacío,
su stdout. Por eso el JSON del contrato inválido se guarda en **stderr del check**
pero se muestra en **stdout de la CLI preflight**. La salida de los checks aprobados
queda en el informe. El stdout de preflight no es un informe JSON y el JSON
arquitectónico sigue siendo una cadena dentro del resultado genérico del check.

`timed_out` identifica el timeout: el código del proceso puede ser null o variar
según plataforma y forma de terminación. La captura de timeout usa un proceso
controlado, no una revisión de ArchSentinel completada; la salida parcial no tiene
por qué ser JSON. Los checks restantes continúan. En POSIX, el runner envía SIGTERM
al grupo y programa SIGKILL 500 ms después aunque el proceso inmediato termine
antes. Windows utiliza `taskkill /t /f`.

Una excepción al iniciar el ejecutable aborta antes de guardar un informe nuevo;
— indica que no existe resultado del proceso, no un exitCode null registrado. Un
informe anterior puede seguir describiendo una ejecución antigua aprobada. Revisa
`startedAt`, `finishedAt` y los resultados seleccionados al leer
`.agentic-preflight/latest-report.json`. El comando `report` solo muestra el
informe guardado y devuelve `0` si puede leerlo, incluso con `passed: false`;
utiliza `check`, no `report`, como gate de CI.

Los significados JSON `PASS`/`FAIL`/`ERROR` anteriores pertenecen a ArchSentinel en
modo JSON. Preflight no interpreta el código `2` como una categoría universal de
error para todas las herramientas: otros comandos o fallos del script auxiliar
pueden devolver diagnósticos de texto plano.

## Modelo de seguridad

- Los argumentos MCP pueden seleccionar comprobaciones por nombre, pero no
  ejecutables ni argumentos.
- Cada ejecutable configurado debe aparecer en una lista explícita de
  ejecutables permitidos.
- Las rutas relativas y los enlaces simbólicos no pueden escapar de la raíz del
  proyecto; las rutas absolutas deben estar permitidas explícitamente.
- Los procesos secundarios se ejecutan sin un shell y con un tiempo de espera
  máximo configurable.
- Los errores de las herramientas se depuran y la salida estándar se reserva
  para el protocolo MCP.

La configuración del repositorio continúa considerándose código de confianza.
Revisa los cambios en `agentic-preflight.json` antes de ejecutar comprobaciones
procedentes de una rama que no sea de confianza.

## Desarrollo

Sigue las [instrucciones de contribución](AGENTS.md#ramas-y-contribución) para usar el mismo Git Flow que
ArchSentinel: el trabajo planificado parte de `develop` en ramas `feature/*`
y vuelve a `develop` mediante PR. `main` mantiene la línea estable de producción.

Una rama puede agrupar varias unidades relacionadas que formen una entrega
revisable. Las releases parten de `develop` y se integran en `main`; los hotfixes
parten de `main`. Ambos se sincronizan después con `develop`. CI valida las rutas
de los PR. GitHub borra automáticamente las ramas de origen tras fusionar los PR;
las ramas release/hotfix se conservan hasta ambas integraciones siguiendo AGENTS.
Los roadmaps y notas de trabajo se conservan solo en local y se excluyen del
control de versiones.

```bash
npm install
npm run check
```

El conjunto de pruebas cubre la validación de la configuración, los resultados
correctos, los errores, los tiempos de espera y un recorrido completo entre un
cliente y un servidor MCP reales mediante stdio.

Las pruebas de integración con la CLI externa de ArchSentinel son opt-in. Para
incluirlas, indica la ruta absoluta a la CLI compilada por separado descrita arriba:

```bash
ARCHSENTINEL_CLI="$ARCHSENTINEL_ROOT/dist/cli.js" npm run check
```

Estas pruebas copian el ejemplo a directorios temporales y comprueban un proyecto
válido y otro con una dependencia prohibida de dominio a infraestructura. En el
segundo caso, los tests funcionales y los tipos pasan, pero el gate arquitectónico
falla. Sin `ARCHSENTINEL_CLI`, se omiten estos casos de integración; la suite
habitual sigue sin necesitar una instalación de ArchSentinel. Una ruta configurada
inválida hace fallar la preparación.

La suite también comprueba contratos de arquitectura inválidos. La
[matriz de resultados](#resultados-e-informes) detalla códigos, streams e informes.
Las pruebas de lanzamiento fallido y timeout usan procesos controlados y se
ejecutan sin ArchSentinel instalado; incluyen la conservación del informe anterior
y la comprobación del arranque y terminación de los procesos.

### Verificar la integración MCP nativa desde un clon limpio

Parte de un clon limpio de una revisión de Preflight que incluya esta suite.
Sigue la [preparación del fixture TypeScript](#fixture-de-arquitectura-typescript)
para ejecutar `npm ci` y compilar ArchSentinel desde el commit fijado, con su
lockfile congelado y en un directorio aparte. Luego ejecuta esto desde la raíz
del clon de Preflight:

```bash
ARCHSENTINEL_CLI="${ARCHSENTINEL_ROOT:?Indica la ruta absoluta del clon de ArchSentinel}/dist/cli.js" \
ARCHSENTINEL_MCP="$ARCHSENTINEL_ROOT/dist/mcp.js" \
  npm run check
```

La suite nativa copia `examples/archsentinel-demo` a directorios temporales,
conserva `test` y `typecheck` y reemplaza el comando `checks.architecture`
heredado por el bloque `architecture` de v2. El cliente del agente se conecta
solo a Preflight, que arranca el MCP de ArchSentinel fijado. La suite verifica
`PASS`, `FAIL` y `ERROR`, compara la respuesta inmediata, el informe v2
guardado y `latest_report`, y comprueba la recuperación y el cierre de
procesos. El ejemplo original sigue en v1. Las comprobaciones se ejecutan sin
proveedor de modelos ni credenciales de este. Sin `ARCHSENTINEL_MCP`, se omiten
los casos nativos; si la ruta no está vacía pero es inválida, la suite falla.

La [primera ejecución en GitHub Actions](https://github.com/Snake12Doc/ArchSentinel/actions/runs/49116479244)
aprobó los cinco casos MCP reales con Preflight `2709dd2` y ArchSentinel
`ba2d2d9`. El workflow manual se ejecuta en el repositorio privado de
ArchSentinel; consultar los logs requiere acceso a ese repositorio.

## Licencia

MIT
