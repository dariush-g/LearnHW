class Node {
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
