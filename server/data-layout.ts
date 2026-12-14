// Where Paseo's home is and where the plugin keeps its files under it.

export function paseoHome(variable: string | undefined, userHome: string): string {
  throw new TypeError(`paseoHome is not written yet (${variable}, ${userHome})`);
}

export function dataLayout(home: string): { state: string; observers: string } {
  throw new TypeError(`dataLayout is not written yet (${home})`);
}
