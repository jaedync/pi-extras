/** A run that ends before its script is through, in the words that the band, the tool's row and /swarm share. */
interface Ending { readonly draining?: boolean }

/** While its last agents work: a drain lets them finish. */
export const endingWord = ({ draining }: Ending): string => (draining ? "finishing" : "stopping");
/** After its report. */
export const endedWord = ({ draining }: Ending): string => (draining ? "ended early" : "ended at a cap");
