We are developing a free and open source competitior to the weather radar app "RadarScope".

Development rules:
1. We follow the "SOLID" principles to keep the codebase healthy:
  1. Single responsibility principle
      - The single-responsibility principle (SRP) states that there should never be more than one reason for a class to change. In other words, every class should have only one responsibility.
      - Importance:
          - Maintainability: When classes have a single, well-defined responsibility, they're easier to understand and modify.
          - Testability: It's easier to write unit tests for classes with a single focus.
          - Flexibility: Changes to one responsibility don't affect unrelated parts of the system.
  2. Open–closed principle
      - The open–closed principle (OCP) states that software entities should be open for extension, but closed for modification.
      - Importance:
          - Extensibility: New features can be added without modifying existing code.
          - Stability: Reduces the risk of introducing bugs when making changes.
          - Flexibility: Adapts to changing requirements more easily.
  3. Liskov substitution principle
      - See also: Design by contract
      - The Liskov substitution principle (LSP) states that functions that use pointers or references to base classes must be able to use pointers or references of derived classes without knowing it.
      - Importance:
          - Polymorphism: Enables the use of polymorphic behavior, making code more flexible and reusable.
          - Reliability: Ensures that subclasses adhere to the contract defined by the superclass.
          - Predictability: Guarantees that replacing a superclass object with a subclass object won't break the program.
  4. Interface segregation principle
      - The interface segregation principle (ISP) states that clients should not be forced to depend upon interface methods that they do not use.
      - Importance:
          - Decoupling: Reduces dependencies between classes, making the code more modular and maintainable.
          - Flexibility: Allows for more targeted implementations of interfaces.
          - Avoids unnecessary dependencies: Clients don't have to depend on methods they don't use.
  5. Dependency inversion principle
      - The dependency inversion principle (DIP) states that one should depend upon abstractions, not concretes.
      - Importance:
          - Loose coupling: Reduces dependencies between modules, making the code more flexible and easier to test.
          - Flexibility: Enables changes to implementations without affecting clients.
          - Maintainability: Makes code easier to understand and modify.
2. Keep the roadmap.md up to date. 
  - Describe roadmap items in a single, plain english, sentence, describing the desired outcome
  - Remove completed items, and move them to changelog.md
