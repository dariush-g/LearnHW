import type { ReactNode } from 'react'

/* ============================================================
 * The reading under the Java Runtime Explorer: how Java's memory is laid
 * out and how its garbage collector decides what to free, in the words of
 * the picture above (frames, arrows, faded garbage, mark and sweep).
 *
 * The "Try it" programs were traced on a real JVM, and they do what their
 * text says (see the GC notes in traces/FORMAT.md): the string loop frees
 * every String but the "" literal, the Integer program keeps 127 (cached)
 * and frees both 128s, and the cycle is freed whole.
 * ============================================================ */

interface Tryout {
  title: string
  says: ReactNode
  code: string
}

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
  {
    title: 'A cycle is still garbage',
    says: (
      <>
        The two nodes point at each other, so each one always has an arrow coming in. That does not matter: once{' '}
        <code>a</code> and <code>b</code> are null, no root reaches them, and the collector frees both.
      </>
    ),
    code: `class Node {
    Node next;
}

void main() {
    Node a = new Node();
    Node b = new Node();
    a.next = b;
    b.next = a;
    a = null;
    b = null;
    System.gc();
}
`,
  },
]

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="panel jr-card">
      <h4 className="h5 jr-card__title">{title}</h4>
      {children}
    </article>
  )
}

export function Explainer({ onTry }: { onTry: ((code: string) => void) | null }) {
  return (
    <section className="jr-learn" aria-labelledby="jr-learn-title">
      <div className="eyebrow">How it works</div>
      <h2 className="h3" id="jr-learn-title">What the picture is showing</h2>

      <h3 className="h5 jr-learn__group">Where things live</h3>
      <div className="jr-learn__grid">
        <Card title="The stack">
          <p>
            Every method call gets a <b>frame</b>: a box holding its parameters and local variables. Calling a method
            pushes a new frame on top; returning pops it off, and its variables are gone. A primitive
            (<code>int</code>, <code>double</code>, <code>char</code>, <code>boolean</code>) sits right in its slot.
          </p>
          <p>
            Each thread has its own stack. A recursion that never stops keeps pushing frames until there is no room:
            that is a <code>StackOverflowError</code>.
          </p>
        </Card>
        <Card title="The heap">
          <p>
            Everything made with <code>new</code> lives on the <b>heap</b>: objects, arrays, Strings, ArrayLists. The
            heap is shared by the whole program, and an object on it outlives the method call that made it.
          </p>
          <p>
            A field lives inside its object. So an <code>int</code> field is on the heap, even though an{' '}
            <code>int</code> local is on the stack.
          </p>
        </Card>
        <Card title="References">
          <p>
            A variable of a class type does not hold the object. It holds a <b>reference</b>, drawn as an arrow.{' '}
            <code>a = b</code> copies the arrow, so both point at the same object, and <code>a == b</code> is true.
          </p>
          <p>
            Passing an object to a method copies the arrow too. The method can change the object, but not which object
            the caller's variable points at. <code>null</code> is an arrow to nothing.
          </p>
        </Card>
        <Card title="Static fields">
          <p>
            A static field belongs to the class, not to any one object, and it lasts as long as the class does (in a
            small program, until it ends). The picture puts them under the stack because, like local variables, they
            are where chains of arrows start.
          </p>
        </Card>
      </div>

      <h3 className="h5 jr-learn__group">The garbage collector</h3>
      <div className="jr-learn__grid">
        <Card title="Reachable or garbage">
          <p>
            The collector starts from the <b>roots</b>: every local variable in every frame, and every static field. An
            object is <b>reachable</b> if some chain of arrows leads to it from a root. Anything else is{' '}
            <b>garbage</b>. The program has no way to use it again, so its memory can be reused.
          </p>
          <p>
            Above, garbage is faded with a dashed border. Objects that only point at each other are still garbage if no
            root reaches them.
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

      <div className="panel jr-card jr-log">
        <h4 className="h5 jr-card__title">Reading the GC log line</h4>
        <p>The banner shows the JVM's own log line for each collection. Each part means:</p>
        <code className="jr-log__line" aria-label="GC(0) Pause Full (System.gc()) 3M->1M(123M) 1.5ms">
          <span className="jr-log__part jr-log__part--n">GC(0)</span>{' '}
          <span className="jr-log__part jr-log__part--kind">Pause Full</span>{' '}
          <span className="jr-log__part jr-log__part--cause">(System.gc())</span>{' '}
          <span className="jr-log__part jr-log__part--size">3M-&gt;1M</span>
          <span className="jr-log__part jr-log__part--heap">(123M)</span>{' '}
          <span className="jr-log__part jr-log__part--time">1.5ms</span>
        </code>
        <dl className="jr-log__parts">
          <dt className="jr-log__part--n">GC(0)</dt>
          <dd>The first collection in this run of the program.</dd>
          <dt className="jr-log__part--kind">Pause Full</dt>
          <dd>The whole heap was collected. <i>Pause Young</i> means only the young generation.</dd>
          <dt className="jr-log__part--cause">(System.gc())</dt>
          <dd>Why it ran. <i>Allocation Failure</i> means a new object did not fit.</dd>
          <dt className="jr-log__part--size">3M-&gt;1M</dt>
          <dd>
            Heap in use before and after, in megabytes. It counts the JVM's own objects too, so it is far more than
            the few objects in the picture.
          </dd>
          <dt className="jr-log__part--heap">(123M)</dt>
          <dd>How big the heap is right now. It can grow up to a set limit (here 128 MB).</dd>
          <dt className="jr-log__part--time">1.5ms</dt>
          <dd>How long the program was paused.</dd>
        </dl>
      </div>

      <h3 className="h5 jr-learn__group">Try it</h3>
      <div className="jr-learn__grid">
        {TRYOUTS.map(t => (
          <article key={t.title} className="panel jr-card jr-try">
            <h4 className="h6 jr-card__title">{t.title}</h4>
            <pre className="jr-try__code"><code>{t.code}</code></pre>
            <p>{t.says}</p>
            {onTry ? (
              <button type="button" className="btn btn--sm jr-try__load" onClick={() => onTry(t.code)}>
                Load into the editor
              </button>
            ) : (
              <p className="muted jr-try__off">Running your own code is not set up on this site yet.</p>
            )}
          </article>
        ))}
      </div>

      <div className="panel jr-card jr-simplified">
        <h4 className="h5 jr-card__title">What the picture simplifies</h4>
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
