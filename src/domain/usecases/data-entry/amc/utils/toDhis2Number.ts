/**
 * DHIS2 refuses a NUMBER data value written with an exponent (E1302, "Value type is NUMBER but the value
 * 4.0000000000000003e-7 is not"). JavaScript's `String(n)` switches to exponent form below 1e-6 and from 1e21,
 * so a tiny computed consumption (for example kilograms of a product with very few packages) would fail the
 * whole import chunk.
 *
 * This writes the same number as plain decimal digits. It works on the shortest round-trip text JavaScript
 * already produces, moving the decimal point only, so nothing is rounded: `Number(toDhis2Number(x)) === x`.
 * Numbers that need no exponent are returned exactly as `String(n)` returns them.
 */
export function toDhis2Number(value: number): string {
    const text = String(value);
    if (!/e/i.test(text)) return text;

    const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(text);
    if (!match) return text;

    const [, sign, intPart = "", fraction = "", exponentText = "0"] = match;
    const exponent = Number(exponentText);
    const digits = intPart + fraction;
    const pointPosition = intPart.length + exponent;

    const plain =
        pointPosition <= 0
            ? `0.${"0".repeat(-pointPosition)}${digits}`
            : pointPosition >= digits.length
            ? `${digits}${"0".repeat(pointPosition - digits.length)}`
            : `${digits.slice(0, pointPosition)}.${digits.slice(pointPosition)}`;

    return `${sign}${plain}`;
}
