# Plan del SDK de Miden para aplicaciones con wallets EVM

Una app que ya usa Reown, Privy o Dynamic debería poder añadir un botón «Usar Miden». La app entrega la wallet que el usuario ha elegido y controla el login, la selección de cuenta y la interfaz. Gotty abre o recupera una cuenta Miden y devuelve su dirección. Para hacer un pago, la wallet firma el resumen mediante EIP-712, Guardian añade su autorización y el cliente envía la transacción a Miden. El pago se expresa en unidades del token elegido y la comisión se paga en USDCx de testnet.

Propongo una primera versión en TypeScript para navegador y testnet. El primer caso de uso completo será enviar USDCx a una dirección Miden y que el destinatario cobre la nota. Una app que ya utilice el cliente multisig de Guardian también podrá consumir el puente EVM directamente como un `Signer`. Así podrá autorizar las operaciones que admita ese cliente desde su propia interfaz. [Cliente multisig de Guardian](https://github.com/OpenZeppelin/guardian/tree/v0.20.0/packages/miden-multisig-client)

## Punto de partida

El piloto con una wallet embebida de Dynamic ya documenta un cobro del faucet, un envío, el cobro del destinatario y una nueva transferencia tras recuperar la cuenta en otro perfil de navegador. El puente de firma ya acepta una dirección, una función `signTypedData` y una comprobación de sesión. La versión 0.1.2 se distribuía como un `.tgz` privado con Dynamic como dependencia obligatoria. Desde la 0.2.0, Dynamic es opcional. [Evidencia en testnet](../demo/README.md#testnet-evidence) · [Puente de firma](./src/signer.ts) · [Manifiesto del paquete](./package.json)

El piloto 0.1.0 rechazaba el servidor público cuando este pasó a Guardian `0.20.0`. El hito 1 se verificó con el paquete 0.1.1, ambos clientes de OpenZeppelin `0.20.0`, sesiones v2 y Miden JS `0.17.8`. [Comprobación del piloto](./src/miden/wallet.ts) · [Notas de la versión 0.20.0](https://github.com/OpenZeppelin/guardian/releases/tag/v0.20.0)

## API del segundo hito

El paquete privado `@gotty/miden` ofrece dos entradas al mismo flujo. `fromEip1193` acepta el proveedor y la dirección seleccionada. `fromTypedDataSigner` acepta esa dirección y una función de firma, por ejemplo la de un cliente viem. React y los SDK de los conectores pertenecen a los ejemplos o a adaptadores opcionales. La app proporciona una señal que se cancela al cambiar de wallet o cerrar su sesión.

```ts
import { connectMiden, fromEip1193, midenTestnet } from '@gotty/miden'

// Al activar Miden desde una sesión EVM existente.
const session = await connectMiden({
  wallet: fromEip1193({ provider, address }),
  network: midenTestnet,
  signal: walletSession.signal,
})

const review = await session.prepareSend({
  to: recipientMidenAddress,
  amount: 1_000_000n, // 1 USDCx de testnet, en unidades mínimas
})

// La app muestra el importe, el destino y la comisión antes de pedir la firma.
if (await ui.confirmTransfer(review)) {
  await session.authorize(review.id)
  ui.showStatus(await session.refresh()) // Volver a consultar mientras pending sea true.
} else {
  session.cancelReview(review.id)
}
```

La misma sesión expone la dirección Miden, el saldo, las notas pendientes, `prepareClaim` y `close`. El primer flujo reutiliza los envíos públicos P2ID y el cobro de notas P2ID y P2IDE públicas o privadas del piloto. Guardian recibe los datos de la nota al preparar su cobro, un detalle que el integrador debe conocer al explicar la privacidad de la operación. [Flujo de la cuenta](./src/miden/wallet.ts) · [Integración actual](./README.md#install-in-another-app)

## Integraciones que vamos a validar

| Conector | Qué proporciona la app | Prueba decisiva |
| --- | --- | --- |
| Dynamic | El cliente y la cuenta EVM ya seleccionada. El adaptador reutiliza la firma de viem y la verificación adicional de Dynamic. | Completar el pago con una wallet embebida con verificación adicional activada y repetir con una externa. El ensayo histórico usó MFA desactivado. [Firma con Dynamic](https://www.dynamic.xyz/docs/javascript/reference/evm/sign-typed-data) |
| Reown AppKit | La dirección activa y el proveedor de `useAppKitProvider('eip155')`. Una app con wagmi también puede entregar su `WalletClient`. | Completar el pago con una extensión y una wallet móvil mediante WalletConnect. Verificar que la sesión autoriza `eth_signTypedData_v4` para la cuenta elegida. [Reown AppKit](https://docs.reown.com/appkit/react/core/hooks#useappkitprovider) · [wagmi](https://wagmi.sh/react/api/hooks/useWalletClient) |
| Privy | La `ConnectedWallet` escogida por el usuario y el proveedor devuelto por `getEthereumProvider()`. | Probar una wallet embebida y una externa en una app con varias wallets vinculadas. Recuperar la cuenta Miden que corresponde a la dirección seleccionada. [Proveedor de Privy](https://docs.privy.io/wallets/using-wallets/ethereum/ethereum-provider) |

El requisito común es una firma ECDSA recuperable que corresponda a la dirección elegida. Cada wallet debe aceptar el dominio EIP-712 de Guardian, compuesto por nombre y versión, y firmar el mensaje tal como lo genera su SDK. La firma de descubrimiento verifica que la clave corresponde a esa dirección. Dos proveedores pueden asignar wallets embebidas distintas al mismo correo. Las smart wallets que dependen de ERC-1271 requieren una vía de autorización específica. [Firmante de Guardian](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/signers/ledger.ts) · [Dominios EIP-712](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/utils/eip712.ts)

## Decisiones de integración del segundo hito

| Decisión validada en el consejo | Fundamento y comprobación |
| --- | --- |
| La app entrega la dirección y el proveedor o la función de firma de su wallet seleccionada. | Reown expone el proveedor por red, Privy permite escoger una wallet vinculada y viem acepta una cuenta explícita en cada firma. Una app puede mantener su propio login y su propia versión de viem. Los ejemplos compilan contra los tipos de ambos conectores. [Reown](https://docs.reown.com/appkit/react/core/hooks#useappkitprovider) · [Privy](https://docs.privy.io/wallets/using-wallets/ethereum/ethereum-provider) · [viem](https://viem.sh/docs/actions/wallet/signTypedData) · [Ejemplos](../examples/) |
| Cada dispositivo abre su propia sesión de Guardian con la misma identidad EVM. | El permiso delegado autoriza las consultas del cliente. El pago requiere otra firma sobre la transacción revisada. En dos perfiles recuperamos la misma cuenta y comprobamos que cerrar la primera sesión deja operativa la segunda y conserva el nonce. Bread también admite claves independientes por dispositivo mediante cambios en el conjunto de firmantes, una operación de cuenta distinta de abrir esta sesión. [Sesiones de Guardian](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/session/manager.ts) · [Prueba multidispositivo de Bread](https://github.com/0xMiden/wallet/blob/c97a50fa7f1151d89b0ff4dd5746bb5c5f7465f4/playwright/e2e/tests/multi-device/roles-guardian-switch.spec.ts) |
| La caducidad devuelve el control a la app y la reconexión requiere una acción del usuario. | El cliente HTTP de Guardian puede recurrir a la wallet en la misma petición que detecta la caducidad. La API cierra esa sesión Miden con un error tipado. La prueba de navegador comprobó que la lectura termina sin abrir una firma y que la sesión EVM sigue activa. [Autenticación HTTP de Guardian](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/guardian-client/src/http.ts) · [Guía de sesiones](./README.md#use-the-same-account-on-two-devices) |
| Una firma pendiente pertenece a una revisión concreta. | Guardian envía la aprobación al recibir la firma. La cancelación debe llegar al firmante antes de que este devuelva el resultado. Una prueba instalable prepara una revisión, la cancela con la wallet abierta y comprueba que Guardian recibe cero aprobaciones. [Secuencia de firma de Guardian](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L2796-L2821) · [Prueba sobre el paquete](../README.md#browser-regression-on-testnet) |

## Pagos con otros tokens fungibles

En la versión 0.4.0, el SDK identifica cada token por la cuenta del faucet emisor. Usa unidades mínimas enteras y devuelve tanto el emisor del pago como el de la comisión. La demo muestra símbolo y decimales cuando conoce el emisor y usa el ID y las unidades mínimas en los demás casos. Bread también obtiene el emisor y el importe de la nota y resuelve los metadatos por separado. En Safe, el campo `gasToken` identifica el activo de la comisión. [Notas en Bread](https://github.com/0xMiden/wallet/blob/a9e5d1286edde50cb45fb825630b883d2d381f40/src/lib/miden/sdk/input-note-detail.ts#L41-L58) · [Registro de tokens de Miden](https://github.com/0xMiden/token-list) · [Safe API Kit](https://docs.safe.global/reference-sdk-api-kit/proposetransaction)

El consejo acordó conservar el buzón de USDCx que ya usan las apps. Una app que muestra otros tokens indica qué emisores quiere consultar. Para importar un archivo privado, el receptor proporciona el emisor que espera. Antes de la firma, el cliente comprueba que el resumen de Guardian corresponde a la nota revisada, al movimiento de fondos esperado y a la comisión nativa. En testnet se cobró la emisión de un segundo token, se enviaron 375 unidades en privado y se devolvieron 125 en público. [Resumen de Guardian](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L3800-L3877) · [API de pagos](./README.md#transfer-another-fungible-token) · [Transacciones confirmadas](../demo/README.md#sdk-040-with-a-second-fungible-token)

El primer cobro de una cuenta privada materializa su código y todos sus slots de almacenamiento. La 0.4.0 rechazaba esa operación. Desde la 0.4.1, el cliente contrasta con la cuenta registrada el código, cada slot y todas las entradas de sus mapas. En los pagos posteriores exige que el código y el almacenamiento permanezcan intactos. La prueba de Privy confirmó el primer cobro desde dos cuentas nuevas, una embebida y una externa. [Conversión de cuenta a delta en Miden](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/account/mod.rs#L391-L443) · [Serialización del delta](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/account/delta/mod.rs#L410-L417) · [Recibos de Privy](../examples/README.md#privy-embedded-and-external-wallets)

## Hitos y criterios de aceptación

1. **Restablecer el piloto. Completado el 1 de diciembre de 2026.** El piloto recuperó en un perfil limpio la dirección y los 9,999874 USDCx de una cuenta financiada con el cliente 0.19.0. El emisor envió 1 USDCx y el destinatario cobró la misma nota en testnet. [Transacciones y saldos verificados](../demo/README.md#guardian-0200-on-1-december-2026)
2. **Extraer el SDK y convertir la demo en su primer consumidor. Completado.** La app entrega a `connectMiden` su proveedor EIP-1193 o su función `signTypedData`. La demo usa el adaptador opcional de Dynamic. Dos perfiles con las dos formas de conexión recuperaron simultáneamente la misma cuenta y sus 8,999748 USDCx. Cerrar una sesión permitió a la otra seguir consultando el saldo sin pedir otra firma. Los ejemplos muestran cómo entregar la wallet seleccionada por Reown o Privy. [API de integración](./README.md) · [Prueba con dos sesiones](../demo/README.md#sdk-021-with-two-active-sessions) · [Ejemplos](../examples/)
3. **Probar la portabilidad y los fallos reales.** Reown AppKit, Dynamic y Privy recuperaron la misma cuenta de testnet con una wallet externa. La extensión MetaMask con Reown y dos wallets externas con Privy completaron envíos y cobros de 0,01 USDCx. Con la 0.4.1, la wallet embebida de Privy cobró su primer USDCx, envió 0,01 a la cuenta Miden de la externa vinculada y esta cobró la nota. La wallet nativa de referencia de Reown recuperó dos cuentas en un iPhone simulado y completó el mismo pago por el relay de WalletConnect. Para abrir las cuentas hubo que espaciar las tres firmas. Quedan pendientes el teléfono físico, MetaMask Mobile y el pago con verificación adicional de Dynamic. La versión 0.3.0 incorporó errores tipados, historial paginado, estado observable y recuperación de operaciones. Tras perder la respuesta de un envío privado, otro perfil identificó la transacción original y el destinatario cobró la nota. [Pruebas por conector](../examples/README.md#verification) · [Envíos privados y cobros](../demo/README.md#sdk-030-with-private-notes-and-interrupted-submission)
4. **Distribuir una beta de testnet.** Entregar una versión npm etiquetada `beta` con tipos, licencia acordada, tres ejemplos instalables, guía de migración desde el `.tgz` y matriz con las versiones y wallets probadas. El archivo de la 0.4.1 ya se instaló en consumidores externos con Vite y Next.js. En Next.js 16.4.6, tanto Turbopack como webpack cargaron los 20,6 MiB de WASM al activar Miden y recuperaron una cuenta existente. Como objetivo de adopción, dos equipos externos deberían poder obtener una dirección y confirmar su primer pago siguiendo la guía en menos de 30 minutos, con una cuenta de prueba financiada. [Pruebas de instalación y navegador](../examples/README.md#verification)

## Siguiente interacción con una aplicación Miden

El primer incremento propuesto es aceptar una oferta privada de intercambio entre dos fungibles mediante una nota `SWAP` estándar. La app entregará el archivo de la oferta y su ID. El SDK verificará la inclusión, el script, ambos emisores y los importes. Reconstruirá el destinatario P2ID a partir del creador y del número de serie de la oferta y comprobará que coincide con el compromiso de retorno. La revisión mostrará qué recibe y qué entrega la cuenta seleccionada, quién recibe el pago de retorno y cuánto se paga de comisión en USDCx. Guardian ya ofrece un constructor para consumir una nota autenticada. Publicar ofertas desde el SDK será un incremento posterior. [Contrato SWAP de Miden](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-standards/asm/standards/notes/swap.masm) · [Constructor de consumo de Guardian](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/transaction/consumeNotes.ts#L11-L39)

Antes de pedir una firma EIP-712, el SDK tendrá que reconstruir localmente la petición con el mismo bloque y salt, contrastar su compromiso con el que va a firmar y verificar los efectos sobre notas, código, almacenamiento y vault. Para propuestas personalizadas, Guardian vuelve a ejecutar la petición al prepararla para su envío, una vez recogidas las firmas. La app anfitriona forma parte de la frontera de confianza. Si una wallet acepta peticiones de otras dApps, su propia interfaz deberá identificar el origen y la cuenta y pedir permiso antes de compartir los datos privados con los servicios. La compatibilidad con aplicaciones que usan la interfaz de una wallet Miden deberá probarse en un adaptador opcional. [Verificación de propuestas de Guardian](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L3818-L3831) · [Preparación de la ejecución](https://github.com/OpenZeppelin/guardian/blob/v0.20.0/packages/miden-multisig-client/src/multisig.ts#L3110-L3141) · [Permisos de aplicaciones en Bread](https://github.com/0xMiden/wallet/blob/c97a50fa7f1151d89b0ff4dd5746bb5c5f7465f4/src/lib/miden/back/dapp.ts#L1742-L1758)

La prueba de aceptación requerirá dos cuentas, dos emisores y tres transacciones confirmadas en testnet. Una wallet de referencia creará la oferta y guardará los datos esperados del retorno. La app con Gotty aceptará el intercambio desde un perfil independiente. La primera wallet identificará la nota emitida durante el consumo y la cobrará. El ID definitivo también depende de los metadatos de quien la emite. Se verificarán los dos saldos, ambas notas y las comisiones. Un emisor, importe o destino modificado deberá detener la operación antes de la firma. Denegar la divulgación deberá impedir que Guardian reciba el cuerpo de la oferta. [Retorno de una nota SWAP](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-standards/src/note/swap.rs#L189-L196) · [Cálculo del ID de la nota](https://github.com/0xMiden/protocol/blob/v0.17.1/crates/miden-protocol/src/note/note_id.rs#L18-L29)

## Camino a producción

En un recorrido del piloto se registraron cinco firmas hasta la primera confirmación. Durante la beta mediremos por conector cuántas firmas requiere abrir, recuperar y usar una cuenta y cuánto tarda cada paso. [Medición del piloto](../demo/README.md#testnet-evidence)

La decisión de pasar a mainnet dependerá de verificar allí la compatibilidad del protocolo y los servicios, asignar responsables de Guardian, RPC, transporte de notas y prover, y ensayar la recuperación ante una caída o rotación de Guardian. Antes de usar fondos reales, revisar de forma independiente la autorización, el aislamiento de sesiones y los datos que ve cada servicio. Quedan por diseñar la revisión de operaciones de contratos Miden, los pagos con NFT y las notas que incluyen varios activos.
