package ia;

import jason.asSemantics.*;
import jason.asSyntax.*;

import java.util.*;

/**
 * ia.compute_scores(+MsgData, -Scores, -GlobalPolarization, -DeepestLeaf, -VoteStats)
 *
 * MsgData: list of msg(Id, Original, Votes, RelAbs) terms.
 *          Collected in ASL via .findall after !wait_for_percepts guarantees
 *          all percepts are present.
 *
 * Pure computation, no belief base access.
 *
 * Definitions (see thesis chapter "Abordajes para la medicion de la polarizacion"):
 *
 *   impact_a       = (sum_k k * v_k / sum_k v_k) / 4                     (eq:ac_impact)
 *   depth_a        = (dist_to_root + 1) / (maxdepth + 1)                 (eq:ac_depth)
 *   relation_abs_a = +1 for the root (original <= 0), otherwise the given value (+1 / -1)
 *   x_a = score_a  = impact_a * depth_a * relation_abs_a                 (eq:ac_score)
 *
 *   A+ = |{x_a > 0}| / n,   A- = |{x_a < 0}| / n,   dA = |A+ - A-|
 *   gc+ = mean of positive scores, gc- = mean of negative scores
 *   d   = |gc+ - gc-| / 2
 *   mu  = (1 - dA) * d                                                   (eq:ac_mu)
 *   mu_max = 1 - (1/n) * maxdepth / (maxdepth + 1)                       (eq:mu_max_continuo)
 *   mu_norm = mu / mu_max, clamped to [0,1]                              (eq:ac_mu_normalizado)
 *
 * Outputs:
 *   Scores            : list of score(Id, Score, RelationAbs), signed scores
 *   GlobalPolarization: mu (or mu_norm if USE_NORMALIZED), in [0,1]
 *   DeepestLeaf       : Id of the deepest leaf
 *   VoteStats         : list of slot_stats(Mean, Variance), one per vote slot 0..4
 */
public class compute_scores extends DefaultInternalAction {

    /** true: GlobalPolarization = mu / mu_max; false: raw mu. */
    private static final boolean USE_NORMALIZED = true;

    private static final int SLOTS = 5;

    @Override
    public Object execute(TransitionSystem ts, Unifier un, Term[] args) throws Exception {
        if (args.length != 5)
            throw new IllegalArgumentException("compute_scores expects 5 args");

        ListTerm msgData = (ListTerm) args[0];
        int n = msgData.size();
        if (n == 0)
            throw new IllegalArgumentException("compute_scores: empty MsgData");

        // ---- Parse MsgData ----

        List<Integer> ids = new ArrayList<>(n);
        Map<Integer, Integer> originalOf = new HashMap<>(n);
        Map<Integer, List<Integer>> voteMap = new HashMap<>(n);
        Map<Integer, Double> relationAbsMap = new HashMap<>(n);

        for (Term t : msgData) {
            Structure s = (Structure) t;

            int id       = (int) ((NumberTerm) s.getTerm(0)).solve();
            int original = (int) ((NumberTerm) s.getTerm(1)).solve();
            double rel   = ((NumberTerm) s.getTerm(3)).solve();

            ids.add(id);
            originalOf.put(id, original);
            voteMap.put(id, parseVotesList(s.getTerm(2)));
            relationAbsMap.put(id, rel);
        }

        // ---- Pass 1: depths, maxDepth, deepest leaf ----

        Map<Integer, Integer> depthMap = new HashMap<>(n);
        for (int id : ids)
            computeDepth(id, originalOf, depthMap);

        Set<Integer> parents = new HashSet<>(originalOf.values());

        int maxDepth = 0;
        int deepestLeafId = ids.get(0);
        int maxLeafDepth = -1;

        for (int id : ids) {
            int depth = depthMap.get(id);
            boolean isLeaf = !parents.contains(id);

            if (depth > maxDepth)
                maxDepth = depth;

            if (isLeaf && depth > maxLeafDepth) {
                maxLeafDepth = depth;
                deepestLeafId = id;
            }
        }

        // ---- Pass 2: signed scores with depth = (dist + 1) / (maxDepth + 1) ----

        List<Term> scoredTerms = new ArrayList<>(n);
        double sumPos = 0, sumNeg = 0;
        int cntPos = 0, cntNeg = 0;

        for (int id : ids) {
            boolean isRoot = originalOf.get(id) <= 0;
            double rel = isRoot ? 1.0 : relationAbsMap.get(id);

            double impact = computeImpact(voteMap.get(id));
            double depth  = (depthMap.get(id) + 1.0) / (maxDepth + 1.0);
            double score  = impact * depth * rel;

            if (score > 0)      { sumPos += score; cntPos++; }
            else if (score < 0) { sumNeg += score; cntNeg++; }

            scoredTerms.add(ASSyntax.createStructure("score", new Term[]{
                ASSyntax.createNumber(id),
                ASSyntax.createNumber(score),
                ASSyntax.createNumber(rel)
            }));
        }

        // ---- Polarization index mu ----

        double aPlus  = (double) cntPos / n;
        double aMinus = (double) cntNeg / n;
        double deltaA = Math.abs(aPlus - aMinus);

        double mu = 0;
        if (cntPos > 0 && cntNeg > 0) {
            double gcPlus  = sumPos / cntPos;
            double gcMinus = sumNeg / cntNeg;
            double d = Math.abs(gcPlus - gcMinus) / 2.0;
            mu = (1.0 - deltaA) * d;
        }

        double muMax = 1.0 - (1.0 / n) * ((double) maxDepth / (maxDepth + 1.0));
        double muNorm = muMax > 0 ? Math.min(1.0, mu / muMax) : 0;

        double globalPolarization = USE_NORMALIZED ? muNorm : mu;

        // ---- Per-slot vote stats across all feed messages ----

        double[] sum = new double[SLOTS];
        double[] sumSq = new double[SLOTS];

        for (List<Integer> votes : voteMap.values()) {
            for (int k = 0; k < SLOTS; k++) {
                double v = votes.get(k);
                sum[k]   += v;
                sumSq[k] += v * v;
            }
        }

        List<Term> statTerms = new ArrayList<>(SLOTS);

        for (int k = 0; k < SLOTS; k++) {
            double mean = sum[k] / n;
            double var  = (sumSq[k] / n) - (mean * mean);

            statTerms.add(ASSyntax.createStructure("slot_stats", new Term[]{
                ASSyntax.createNumber(mean),
                ASSyntax.createNumber(Math.max(0.0, var))
            }));
        }

        // ---- Log and unify ----

        System.out.println("Computed scores: " + scoredTerms);
        System.out.println("A+=" + aPlus + " A-=" + aMinus + " dA=" + deltaA
                + " mu=" + mu + " mu_max=" + muMax + " mu_norm=" + muNorm);
        System.out.println("Global polarization: " + globalPolarization);
        System.out.println("Deepest leaf ID: " + deepestLeafId);
        System.out.println("Slot stats: " + statTerms);

        return un.unifies(args[1], ASSyntax.createList(scoredTerms))
            && un.unifies(args[2], ASSyntax.createNumber(globalPolarization))
            && un.unifies(args[3], ASSyntax.createNumber(deepestLeafId))
            && un.unifies(args[4], ASSyntax.createList(statTerms));
    }

    // ---- Helpers ----

    /**
     * Distance to the root. A message whose parent is <= 0, or whose parent is
     * not present in the feed, is treated as depth 0.
     */
    private int computeDepth(int id,
                             Map<Integer, Integer> originalOf,
                             Map<Integer, Integer> memo) {

        Integer cached = memo.get(id);
        if (cached != null) return cached;

        Integer parent = originalOf.get(id);

        if (parent == null || parent <= 0 || !originalOf.containsKey(parent)) {
            memo.put(id, 0);
            return 0;
        }

        int depth = 1 + computeDepth(parent, originalOf, memo);
        memo.put(id, depth);
        return depth;
    }

    private double computeImpact(List<Integer> votes) {
        double weighted = 0;
        double total = 0;

        for (int k = 0; k < votes.size(); k++) {
            int v = votes.get(k);
            weighted += k * v;
            total += v;
        }

        if (total == 0) return 0;
        return (weighted / total) / 4.0;
    }

    private List<Integer> parseVotesList(Term t) {
        List<Integer> result = new ArrayList<>(SLOTS);
        ListTerm lt = (ListTerm) t;

        for (Term item : lt) {
            try {
                result.add((int) ((NumberTerm) item).solve());
            } catch (Exception e) {
                throw new RuntimeException("Invalid number term: " + item, e);
            }
        }

        while (result.size() < SLOTS) result.add(0);
        return result;
    }
}