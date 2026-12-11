import type { ReactNode } from 'react'

/* ============================================================
 * The reading under the Java Garbage Collector Visualizer: how the JVM's
 * garbage collector decides what to free, in the words of the picture
 * above (roots, arrows, faded garbage, mark and sweep).
 *
 * The "Try it" programs were traced on a real JVM, and they do what their
 * text says (see the GC notes in traces/FORMAT.md): the string loop frees
 * every String but the "" literal, and the Integer program keeps 127
 * (cached) and frees both 128s. The cycle is the default example.
 *
 * The data-structures card follows HotSpot's Serial collector: mark bits in
 * the object header, stack maps for roots, an explicit mark stack,
 * forwarding pointers for compaction, and a card table (512-byte cards, set
 * by a write barrier) for old-to-young references.
 * ============================================================ */

interface Tryout {
  title: string
  says: ReactNode
  code: string
}

/** Mark and sweep written with the structures the card describes. */
const MARK_SWEEP = `// Mark: set the header bit of everything reachable
Deque<Obj> work = new ArrayDeque<>(roots());   // the mark stack
while (!work.isEmpty()) {
    Obj o = work.pop();
    if (o.header.marked) continue;             // seen already (cycles end here)
    o.header.marked = true;
    for (Obj child : o.references()) {
        if (child != null && !child.header.marked) work.push(child);
    }
}

// Sweep: walk the whole heap; unmarked space joins the free list
for (Obj o : heap.allObjects()) {
    if (o.header.marked) o.header.marked = false;   // clear for next time
    else freeList.add(o.address(), o.size());
}
`

const TRYOUTS: Tryout[] = [
  {
    title: 'Strings never change',
    says: (
      <>
        Each <code>s + i</code> builds a new String, and the one <code>s</code> pointed at becomes garbage. After{' '}
        <code>System.gc()</code>, every old String is freed except <code>""</code>: it is a literal, so the JVM keeps it.
      </>
    ),
    code: `void main() {
    String s = "";
    for (int i = 0; i < 3; i++) {
        s = s + i;
    }
    System.gc();
    System.out.println(s);
}
`,
  },
  {
    title: 'Same value, same object?',
    says: (
      <>
        Boxing 127 twice gives one shared <code>Integer</code>, so <code>a == b</code>. Boxing 128 twice gives two objects,
        so <code>c == d</code> is false. Java caches -128 to 127, which is also why 127 is kept by the JVM after the
        collection while both 128s are freed.
      </>
    ),
    code: `void main() {
    Integer a = 127, b = 127;
    Integer c = 128, d = 128;
    System.out.println(a == b);
    System.out.println(c == d);
    a = b = c = d = null;
    System.gc();
}
`,
  },
]

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="panel jg-card">
      <h4 className="h5 jg-card__title">{title}</h4>
      {children}
    </article>
  )
}

export function Explainer({ onTry }: { onTry: ((code: string) => void) | null }) {
  return (
    <section className="jg-learn" aria-labelledby="jg-learn-title">
      <div className="eyebrow">How it works</div>
      <h2 className="h3" id="jg-learn-title">How Java's garbage collector works</h2>

      <p className="jg-learn__intro">
        Java has no <code>delete</code> or <code>free</code>. You make objects with <code>new</code>, and the JVM's
        garbage collector works out on its own which ones the program can never use again.
      </p>
      <div className="jg-learn__grid">
        <Card title="Reachable or garbage">
          <p>
            The collector starts from the <b>roots</b>: every reference in a local variable of a running method, and
            every static field (the Roots column above). An object is <b>reachable</b> if some chain of arrows leads to
            it from a root. Anything else is{' '}
            <b>garbage</b>. The program has no way to use it again, so its memory can be reused.
          </p>
          <p>
            Above, garbage is faded with a dashed border. Objects that only point at each other are still garbage if no
            root reaches them: that is the default example, a cycle of two Nodes.
          </p>
        </Card>
        <Card title="Mark, then sweep">
          <p>
            A collection has two jobs. <b>Mark</b>: follow every arrow from the roots and mark each object reached (the
            ✓ above). <b>Sweep</b>: free everything left unmarked. The collector used here also slides the survivors
            together, so the free space is one big block.
          </p>
          <p>
            Your program is paused while this happens, a <b>stop-the-world pause</b>. For these small programs it takes
            about a millisecond.
          </p>
        </Card>
        <Card title="When it runs">
          <p>
            Not as soon as something turns into garbage. Java collects when it needs room: a new object does not fit.
            Until then garbage just sits there, which is why the picture can show it.
          </p>
          <p>
            <code>System.gc()</code> asks for a collection now. The JVM may ignore the request, so real programs
            rarely call it; it is here so you can watch. You never free memory yourself in Java.
          </p>
        </Card>
        <Card title="Young and old">
          <p>
            Most objects die young: a temporary String, a loop's iterator. So the heap is split in two. New objects go
            to the <b>young generation</b>, which is collected often and quickly (<i>Pause Young</i>). Objects that
            survive a few of those move to the <b>old generation</b>, which is collected rarely, together with
            everything else (<i>Pause Full</i>). <code>System.gc()</code> always does a full collection.
          </p>
        </Card>
        <Card title="Kept by the JVM">
          <p>
            Sometimes garbage survives a collection. The picture knows your program's roots, but the JVM has a few
            more. String literals stay in the <b>string pool</b>, so <code>"hi"</code> lives as long as its class, and{' '}
            <code>Integer</code> values from -128 to 127 come from a cache. Those get the <i>kept by JVM</i> tag.
          </p>
        </Card>
        <Card title="Leaks still happen">
          <p>
            The collector frees what is <i>unreachable</i>, not what is <i>unneeded</i>. A static list that keeps
            growing holds on to everything ever added to it. In the Garbage example, the Point in <code>saved</code>{' '}
            survives the collection for exactly that reason. This is how Java programs leak memory.
          </p>
        </Card>
      </div>

      <div className="panel jg-card jg-ds">
        <h4 className="h5 jg-card__title">The data structures behind a collector</h4>
        <p>
          A garbage collector is an ordinary program running inside the JVM, built from a handful of data structures.
          These are the ones HotSpot's Serial collector (the one used here) relies on.
        </p>
        <dl className="jg-ds__list">
          <dt>Object header</dt>
          <dd>
            Every object starts with a hidden header word. The collector keeps its <b>mark bit</b> there, so marking an
            object is just setting a bit. No separate "visited" set is needed, and the bits are cleared after the
            collection.
          </dd>
          <dt>Root set</dt>
          <dd>
            The starting points. For each method that can be paused, the JVM records which stack slots hold references
            (a <b>stack map</b>), so the collector can tell an arrow from an <code>int</code>. Static fields come from each
            loaded class. The Roots column above is this set.
          </dd>
          <dt>Mark stack</dt>
          <dd>
            A worklist of objects already found but not yet looked inside. Marking pops one, marks it, and pushes
            everything it points to. It is an explicit stack rather than recursion, because a long linked list would
            overflow the call stack. In the usual picture, objects are <i>white</i> (not reached), <i>grey</i> (on the
            stack) or <i>black</i> (done). When no grey ones are left, the white ones are garbage.
          </dd>
          <dt>Free list / bump pointer</dt>
          <dd>
            How space gets handed out again. A plain sweep links the freed chunks into a <b>free list</b> that{' '}
            <code>new</code> searches for a big enough gap. A collector that compacts leaves all the free space in one
            block, so <code>new</code> only has to bump a pointer forward. That is why allocation in Java is so fast.
          </dd>
          <dt>Forwarding pointer</dt>
          <dd>
            When objects move, during compaction or when survivors are copied out of the young generation, each one's
            new address is written into its old header. Then every reference to it, in fields and on the stack, can be
            updated to the new place.
          </dd>
          <dt>Card table</dt>
          <dd>
            The trick that makes young collections cheap. The old generation is split into 512-byte <b>cards</b>, with
            one byte per card in a table. Whenever the program stores a reference into an object, a small piece of code
            the JVM adds (a <b>write barrier</b>) marks that card dirty. A young collection then treats only the dirty
            cards as extra roots, instead of scanning the whole old generation for arrows into the young one.
          </dd>
        </dl>
        <p className="jg-ds__lead">Mark and sweep with the first four:</p>
        <pre className="jg-try__code"><code>{MARK_SWEEP}</code></pre>
        <p>
          The real collectors add the others on top. The Serial full collection marks this way, then works out each
          survivor's new address (forwarding pointers), fixes every reference, and slides the objects together. Its
          young collection copies survivors into an empty space and uses that space itself as the worklist, scanning
          the copies in order, with the card table supplying the arrows from old objects. The mark in the picture
          spreads one arrow at a time to show how far each object is from a root. A real mark stack visits them in a
          different order but marks the same objects.
        </p>
      </div>

      <div className="panel jg-card jg-log">
        <h4 className="h5 jg-card__title">Reading the GC log line</h4>
        <p>The banner shows the JVM's own log line for each collection. Each part means:</p>
        <code className="jg-log__line" aria-label="GC(0) Pause Full (System.gc()) 3M->1M(123M) 1.5ms">
          <span className="jg-log__part jg-log__part--n">GC(0)</span>{' '}
          <span className="jg-log__part jg-log__part--kind">Pause Full</span>{' '}
          <span className="jg-log__part jg-log__part--cause">(System.gc())</span>{' '}
          <span className="jg-log__part jg-log__part--size">3M-&gt;1M</span>
          <span className="jg-log__part jg-log__part--heap">(123M)</span>{' '}
          <span className="jg-log__part jg-log__part--time">1.5ms</span>
        </code>
        <dl className="jg-log__parts">
          <dt className="jg-log__part--n">GC(0)</dt>
          <dd>The first collection in this run of the program.</dd>
          <dt className="jg-log__part--kind">Pause Full</dt>
          <dd>The whole heap was collected. <i>Pause Young</i> means only the young generation.</dd>
          <dt className="jg-log__part--cause">(System.gc())</dt>
          <dd>Why it ran. <i>Allocation Failure</i> means a new object did not fit.</dd>
          <dt className="jg-log__part--size">3M-&gt;1M</dt>
          <dd>
            Heap in use before and after, in megabytes. It counts the JVM's own objects too, so it is far more than
            the few objects in the picture.
          </dd>
          <dt className="jg-log__part--heap">(123M)</dt>
          <dd>How big the heap is right now. It can grow up to a set limit (here 128 MB).</dd>
          <dt className="jg-log__part--time">1.5ms</dt>
          <dd>How long the program was paused.</dd>
        </dl>
      </div>

      <h3 className="h5 jg-learn__group">Try it</h3>
      <div className="jg-learn__grid">
        {TRYOUTS.map(t => (
          <article key={t.title} className="panel jg-card jg-try">
            <h4 className="h6 jg-card__title">{t.title}</h4>
            <pre className="jg-try__code"><code>{t.code}</code></pre>
            <p>{t.says}</p>
            {onTry ? (
              <button type="button" className="btn btn--sm jg-try__load" onClick={() => onTry(t.code)}>
                Load into the editor
              </button>
            ) : (
              <p className="muted jg-try__off">Running your own code is not set up on this site yet.</p>
            )}
          </article>
        ))}
      </div>

      <div className="panel jg-card jg-simplified">
        <h4 className="h5 jg-card__title">What the picture simplifies</h4>
        <ul>
          <li>
            Collections show only their elements. An ArrayList really keeps them in a hidden array, and a HashMap in
            hidden nodes.
          </li>
          <li>
            Objects made and dropped within one line, such as the pieces of <code>a + b + c</code>, are never drawn. The
            collector frees them too, and the log's sizes count them.
          </li>
          <li>
            Programs here run with the simple <b>Serial</b> collector, so every run looks the same. Most real servers
            use <b>G1</b>, which splits the heap into many regions and does much of its marking while the program keeps
            running. The ideas are the same: roots, reachability, young and old.
          </li>
        </ul>
      </div>
    </section>
  )
}
