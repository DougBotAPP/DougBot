import Scan from "../../(auth)/scan";

/** The QR code scanner while signed in (Servidor da equipe): the same one as signed out, which opens `/connect`. */
export default function MeScanRoute() {
  return <Scan />;
}
